import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MacFacts } from './lend.ts';
import { callMac, createKeyPair, decodeInvite, inviteKey, isLendId, PairError, plainText } from './ssh.ts';
import type { Message, Target } from './ssh.ts';
import type { BorrowRecord, Store } from './store.ts';

function readFacts(reply: Message, fallback: string): MacFacts {
  const raw = (reply.facts ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof raw[key] === 'string' ? plainText(raw[key], 40) || undefined : undefined);
  return { name: plainText(raw.name) || fallback, kiln: text('kiln') ?? 'unknown', macos: text('macos'), xcode: text('xcode'), flutter: text('flutter') };
}

/** One line on what the Mac has, such as "macOS 27.1, Xcode 27.2, ready to build iOS". */
export function factsLine(facts: MacFacts): string {
  const parts = [facts.macos && `macOS ${facts.macos}`, facts.xcode && `Xcode ${facts.xcode}`, facts.flutter && `Flutter ${facts.flutter}`, `Kiln ${facts.kiln}`];
  return [...parts.filter(Boolean), facts.xcode ? 'ready to build iOS' : 'no Xcode yet, so it can’t build iOS'].join(', ');
}

/** This computer's side of pairing: the Macs it may use. */
export class Borrower {
  private readonly store: Store;
  private readonly home: string;
  private readonly reach: typeof callMac;

  constructor(options: { store: Store; home: string; call?: typeof callMac }) {
    this.store = options.store;
    this.home = options.home;
    this.reach = options.call ?? callMac;
  }

  private folder(id: string): string {
    if (!isLendId(id)) throw new PairError('No such Mac.');
    return join(this.home, 'borrow', id);
  }

  list(): BorrowRecord[] {
    return this.store.borrows();
  }

  /** Asks the Mac who it is, without using the code up. */
  async look(code: string): Promise<{ id: string; facts: MacFacts }> {
    const invite = decodeInvite(code);
    if (this.store.borrow(invite.id)) throw new PairError(`You’re already connected to ${invite.name}.`);
    const { reply } = await this.reach(invite, inviteKey(invite), { type: 'hello' });
    return { id: invite.id, facts: readFacts(reply, invite.name) };
  }

  /** Uses the code up: the Mac swaps its key for one only this computer has. */
  async add(code: string): Promise<BorrowRecord> {
    const invite = decodeInvite(code);
    if (this.store.borrow(invite.id)) throw new PairError(`You’re already connected to ${invite.name}.`);
    const folder = this.folder(invite.id);
    const pair = createKeyPair();
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const keyFile = join(folder, 'key');
    writeFileSync(keyFile, pair.privateKey, { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    let address: string;
    try {
      ({ address } = await this.reach(invite, inviteKey(invite), { type: 'pair', key: pair.publicKey }));
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
    const { seed: _seed, expires: _expires, ...target } = invite;
    this.store.addBorrow({ ...target, addresses: [address, ...invite.addresses.filter((a) => a !== address)] });
    return this.check(invite.id).catch(() => this.store.borrow(invite.id)!);
  }

  private async call(id: string, message: Message, timeoutMs?: number): Promise<Message> {
    const mac = this.store.borrow(id);
    if (!mac) throw new PairError('No such Mac.');
    const target: Target = mac;
    const key = readFileSync(join(this.folder(id), 'key'), 'utf8');
    return (await this.reach(target, key, message, timeoutMs)).reply;
  }

  async check(id: string): Promise<BorrowRecord> {
    const mac = this.store.borrow(id);
    if (!mac) throw new PairError('No such Mac.');
    this.store.saveFacts(id, readFacts(await this.call(id, { type: 'hello' }), mac.name));
    return this.store.borrow(id)!;
  }

  /** Forgets the Mac here. Says whether the Mac heard and forgot this computer too. */
  async remove(id: string): Promise<{ told: boolean }> {
    if (!this.store.borrow(id)) throw new PairError('No such Mac.');
    const told = await this.call(id, { type: 'goodbye' }, 15_000).then(
      () => true,
      () => false,
    );
    this.store.removeBorrow(id);
    rmSync(this.folder(id), { recursive: true, force: true });
    return { told };
  }
}
