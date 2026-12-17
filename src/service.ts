import { join } from 'node:path';

export type ServiceKind = 'launchd' | 'systemd';
export type ServiceAction = 'install' | 'restart' | 'uninstall';

export interface ServicePaths {
  node: string;
  cli: string;
  /** Kiln's data folder. */
  home: string;
  /** PATH for builds, so they find the same tools as the terminal. */
  path: string;
}

export const LAUNCHD_LABEL = 'dev.kiln-ci';
export const SYSTEMD_UNIT = 'kiln-ci.service';

export function serviceKind(platform: NodeJS.Platform = process.platform): ServiceKind | undefined {
  if (platform === 'darwin') return 'launchd';
  if (platform === 'linux') return 'systemd';
  return undefined;
}

export function serviceFile(kind: ServiceKind, userHome: string): string {
  return kind === 'launchd'
    ? join(userHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
    : join(userHome, '.config', 'systemd', 'user', SYSTEMD_UNIT);
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function launchAgent(p: ServicePaths): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(p.node)}</string>
    <string>${xml(p.cli)}</string>
    <string>start</string>
    <string>--no-open</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(p.path)}</string>
    <key>KILN_HOME</key><string>${xml(p.home)}</string>
    <key>KILN_SERVICE</key><string>1</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(join(p.home, 'logs', 'kiln.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(p.home, 'logs', 'kiln.err.log'))}</string>
</dict>
</plist>
`;
}

/** systemd reads %x as a specifier and \ and " as escapes, even inside quotes. */
const quoted = (text: string) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

export function systemdUnit(p: ServicePaths): string {
  const env = (name: string, value: string) => `Environment=${quoted(`${name}=${value}`)}`;
  return `[Unit]
Description=Kiln CI
After=network-online.target

[Service]
ExecStart=${quoted(p.node)} ${quoted(p.cli)} start --no-open
${env('PATH', p.path)}
${env('KILN_HOME', p.home)}
${env('KILN_SERVICE', '1')}
${env('LANG', 'C.UTF-8')}
Restart=always
RestartSec=3
StandardOutput=append:${join(p.home, 'logs', 'kiln.out.log').replace(/%/g, '%%')}
StandardError=append:${join(p.home, 'logs', 'kiln.err.log').replace(/%/g, '%%')}

[Install]
WantedBy=default.target
`;
}

/** The commands that apply [action]; [existed] says the service was already set up, so it's reloaded. */
export function serviceCommands(kind: ServiceKind, action: ServiceAction, file: string, existed: boolean): string[][] {
  const again = action === 'restart' || existed;
  if (kind === 'launchd') {
    if (action === 'uninstall') return [['launchctl', 'unload', file]];
    return [...(again ? [['launchctl', 'unload', file]] : []), ['launchctl', 'load', '-w', file]];
  }
  const ctl = (...args: string[]) => ['systemctl', '--user', ...args];
  if (action === 'uninstall') return [ctl('disable', '--now', SYSTEMD_UNIT)];
  if (again) return [ctl('daemon-reload'), ctl('enable', SYSTEMD_UNIT), ctl('restart', SYSTEMD_UNIT)];
  return [ctl('daemon-reload'), ctl('enable', '--now', SYSTEMD_UNIT)];
}

/** True in the Kiln that launchd or systemd started, which may restart itself. */
export function underService(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.KILN_SERVICE === '1') return true;
  return platform === 'darwin' && env.XPC_SERVICE_NAME === LAUNCHD_LABEL;
}
