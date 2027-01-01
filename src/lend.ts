import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, hostname, networkInterfaces, userInfo } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { runCommand } from './doctor.ts';
import type { CommandResult } from './doctor.ts';
import { authorizedLine, callMac, createKeyPair, encodeInvite, isAddress, isLendId, isPublicKey, PairError, plainText, updateAuthorizedKeys } from './ssh.ts';
import type { Message } from './ssh.ts';
import type { LendRecord, Store } from './store.ts';
import { currentVersion } from './updates.ts';

const HOUR = 60 * 60 * 1000;
const MAX_REQUEST = 16 * 1024;
const TAILSCALE_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
export const REMOTE_LOGIN_OFF =
  'Remote Login is off on this Mac. Turn it on for your user only, in System Settings → General → Sharing, then try again.';

export interface MacFacts {
  name: string;
  kiln: string;
  macos?: string;
  xcode?: string;
  flutter?: string;
}

export interface LenderOptions {
  store: Store;
  /** Kiln's data folder. */
  home: string;
  /** How the borrower's key starts this Kiln. */
  node: string;
  cli: string;
  platform?: NodeJS.Platform;
  /** The port sshd listens on. */
  port?: number;
  authorizedKeys?: string;
  run?: (command: string, args: string[]) => Promise<CommandResult>;
  /** How to reach a Mac. Tests replace it. */
  call?: typeof callMac;
}

const shellQuoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** This Mac's side of pairing: who may build here. */
export class Lender {
  private readonly options: LenderOptions;
  private readonly port: number;
  private readonly keysFile: string;
  private readonly run: (command: string, args: string[]) => Promise<CommandResult>;

  constructor(options: LenderOptions) {
    this.options = options;
    this.port = options.port ?? 22;
    this.keysFile = options.authorizedKeys ?? join(homedir(), '.ssh', 'authorized_keys');
    this.run = options.run ?? runCommand;
  }

  get supported(): boolean {
    return (this.options.platform ?? process.platform) === 'darwin';
  }

  private async output(command: string, args: string[]): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const tooSlow = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), 20_000)));
    const result = await Promise.race([this.run(command, args).catch(() => undefined), tooSlow]);
    clearTimeout(timer);
    return result?.code === 0 ? result.stdout.trim() : undefined;
  }

  /** The key this Mac's SSH server answers with, or nothing when Remote Login is off. */
  async hostKey(): Promise<string | undefined> {
    const found = await this.output('ssh-keyscan', ['-T', '5', '-t', 'ed25519', '-p', String(this.port), '127.0.0.1']);
    for (const line of (found ?? '').split('\n')) {
      const key = line.split(' ').slice(1, 3).join(' ');
      if (isPublicKey(key)) return key;
    }
    return undefined;
  }

  private async macName(): Promise<string> {
    return plainText(await this.output('scutil', ['--get', 'ComputerName'])) || hostname();
  }

  private async addresses(): Promise<string[]> {
    const local = await this.output('scutil', ['--get', 'LocalHostName']);
    const found = [local ? `${local}.local` : hostname()];
    for (const command of ['tailscale', TAILSCALE_APP]) {
      const status = await this.output(command, ['status', '--json']);
      if (!status) continue;
      try {
        const name = String(JSON.parse(status).Self?.DNSName ?? '').replace(/\.$/, '');
        if (name) found.push(name);
      } catch {
        // Not signed in to Tailscale.
      }
      break;
    }
    // Linux can't always look up .local names.
    for (const list of Object.values(networkInterfaces())) {
      for (const entry of list ?? []) {
        if (entry.family === 'IPv4' && !entry.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address)) found.push(entry.address);
      }
    }
    return [...new Set(found)].filter(isAddress).slice(0, 5);
  }

  /** sshd starts this, whatever the borrower asks for. Rewritten each time so updates are picked up. */
  private writeProgram(): string {
    const folder = join(this.options.home, 'lend');
    const file = join(folder, 'serve');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const lines = [
      '#!/bin/sh',
      '# Written by Kiln. People you lend this Mac to can start this, and nothing else.',
      `KILN_HOME=${shellQuoted(this.options.home)}`,
      `PATH=${shellQuoted(process.env.PATH ?? '/usr/bin:/bin')}`,
      'export KILN_HOME PATH',
      `exec ${shellQuoted(this.options.node)} ${shellQuoted(this.options.cli)} lend serve "$@"`,
    ];
    writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o700 });
    chmodSync(file, 0o700);
    return file;
  }

  list(): LendRecord[] {
    this.clearExpired();
    return this.options.store.lends();
  }

  private clearExpired(now = Date.now()) {
    for (const lend of this.options.store.lends()) {
      if (!lend.pairedAt && Date.parse(lend.expiresAt) <= now) this.remove(lend.id);
    }
  }

  async invite(rawName: string, options: { address?: string } = {}): Promise<{ code: string; lend: LendRecord }> {
    if (!this.supported) throw new PairError('Only a Mac can be lent. On this computer, you can borrow one.');
    const name = plainText(rawName);
    if (!name) throw new PairError('Who is it for? Give their name, such as Daniel.');
    if (options.address !== undefined && !isAddress(options.address)) throw new PairError('That address doesn’t look right. Use a name or an IP address.');
    if (this.list().some((l) => l.name.toLowerCase() === name.toLowerCase())) {
      throw new PairError(`${name} is already on the list. Remove them first, or use another name.`);
    }
    const hostKey = await this.hostKey();
    if (!hostKey) throw new PairError(REMOTE_LOGIN_OFF);
    const id = randomBytes(8).toString('hex');
    const expires = Math.floor((Date.now() + HOUR) / 1000);
    const pair = createKeyPair();
    const program = this.writeProgram();
    const user = userInfo().username;
    const mac = await this.macName();
    const addresses = options.address ? [options.address] : await this.addresses();
    const expiresAt = new Date(expires * 1000);
    this.options.store.locked(() => {
      this.options.store.addLend({ id, name, expiresAt: expiresAt.toISOString() });
      updateAuthorizedKeys(this.keysFile, id, authorizedLine({ id, publicKey: pair.publicKey, program, invite: expiresAt }));
    });
    try {
      // Connect the way the borrower will, so a code that can't work is never sent.
      await (this.options.call ?? callMac)({ id, name: 'This Mac', addresses: ['127.0.0.1'], port: this.port, user, hostKey }, pair.privateKey, { type: 'ping' }, 20_000);
      const code = encodeInvite({ id, name: mac, addresses, port: this.port, user, hostKey, seed: pair.seed, expires });
      return { code, lend: this.options.store.lend(id)! };
    } catch {
      this.remove(id);
      throw new PairError(
        `Kiln tried the code on this Mac and it didn’t work. In System Settings → General → Sharing, check that Remote Login allows your user, ${user}.`,
      );
    }
  }

  /** Takes access away at once. */
  remove(id: string): void {
    this.options.store.locked(() => {
      updateAuthorizedKeys(this.keysFile, id);
      this.options.store.removeLend(id);
    });
  }

  async facts(): Promise<MacFacts> {
    const [name, macos, xcode, flutter] = await Promise.all([
      this.macName(),
      this.output('sw_vers', ['-productVersion']),
      this.output('xcodebuild', ['-version']),
      this.output('flutter', ['--version']),
    ]);
    return {
      name,
      kiln: currentVersion(),
      macos: macos ? plainText(macos) : undefined,
      xcode: /^Xcode (\S+)/m.exec(xcode ?? '')?.[1],
      flutter: /^Flutter (\S+)/m.exec(flutter ?? '')?.[1],
    };
  }

  /** Answers one message from a borrower. [invite] is a key that hasn't paired yet. */
  async answer(id: string, invite: boolean, message: Message): Promise<Message> {
    const refuse = (error: string) => ({ ok: false, error });
    const { store } = this.options;
    const lend = isLendId(id) ? store.lend(id) : undefined;
    if (!lend || Boolean(lend.pairedAt) === invite) return refuse('This connection was removed. Ask for a new code.');
    if (invite && Date.parse(lend.expiresAt) <= Date.now()) return refuse('That code has run out. Ask for a new one: codes last an hour.');
    if (message.type === 'ping') return { ok: true };
    if (!invite) store.touchLend(id);
    if (message.type === 'hello') return { ok: true, facts: await this.facts() };
    if (message.type === 'pair' && invite) {
      const key = message.key;
      if (!isPublicKey(key)) return refuse('That request wasn’t complete. Try again.');
      const program = this.writeProgram();
      const paired = store.locked(() => {
        if (!store.pairLend(id)) return false;
        updateAuthorizedKeys(this.keysFile, id, authorizedLine({ id, publicKey: key, program }));
        return true;
      });
      return paired ? { ok: true } : refuse('That code was already used. Ask for a new one.');
    }
    if (message.type === 'goodbye' && !invite) {
      this.remove(id);
      return { ok: true };
    }
    return refuse('This Mac’s Kiln doesn’t know how to do that. It may need an update.');
  }

  /** One message in, one answer out, over SSH's stdin and stdout. */
  async serve(id: string, invite: boolean, input: Readable, output: Writable): Promise<void> {
    let answer: Message;
    try {
      answer = await this.answer(id, invite, await readMessage(input));
    } catch (error) {
      answer = { ok: false, error: error instanceof PairError ? error.message : 'Something went wrong on this Mac. Ask its owner to check Kiln.' };
    }
    await new Promise<void>((resolve) => output.write(`${JSON.stringify({ kiln: 1, ...answer })}\n`, () => resolve()));
  }
}

function readMessage(input: Readable): Promise<Message> {
  return new Promise((resolve, reject) => {
    const bad = () => finish(() => reject(new PairError('This key only works with Kiln. It can’t open a terminal or copy files.')));
    const timer = setTimeout(bad, 15_000);
    let text = '';
    const finish = (then: () => void) => {
      clearTimeout(timer);
      input.removeListener('data', onData);
      input.removeListener('end', bad);
      input.pause();
      then();
    };
    const onData = (chunk: string) => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end < 0) return text.length > MAX_REQUEST ? bad() : undefined;
      try {
        const message = JSON.parse(text.slice(0, end)) as Message;
        if (end > MAX_REQUEST || message?.kiln !== 1) return bad();
        finish(() => resolve(message));
      } catch {
        bad();
      }
    };
    input.setEncoding('utf8');
    input.on('data', onData);
    input.on('end', bad);
  });
}

/** Opens the Sharing page of System Settings. */
export function openSharingSettings(): void {
  if (existsSync('/usr/bin/open')) execFile('/usr/bin/open', ['x-apple.systempreferences:com.apple.Sharing-Settings.extension'], () => undefined);
}
