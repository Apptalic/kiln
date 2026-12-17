const plain = (text: string) => text.replace(/"/g, "'");

/** The command that shows a notification, or none where Kiln has no way to. */
export function notifyCommand(platform: NodeJS.Platform, title: string, text: string): string[] | undefined {
  if (platform === 'darwin') return ['osascript', '-e', `display notification "${plain(text)}" with title "${plain(title)}"`];
  if (platform === 'linux') return ['notify-send', '--app-name=Kiln', title, text];
  return undefined;
}

/** The command that keeps the computer from sleeping until process [pid] ends. */
export function keepAwakeCommand(platform: NodeJS.Platform, pid: number): string[] | undefined {
  if (platform === 'darwin') return ['caffeinate', '-i', '-w', String(pid)];
  if (platform === 'linux') {
    return ['systemd-inhibit', '--what=sleep:idle', '--who=Kiln', '--why=A build is running', 'tail', `--pid=${pid}`, '-f', '/dev/null'];
  }
  return undefined;
}

/** "Mac" on a Mac, "computer" elsewhere, for messages like "Is this Mac online?". */
export function machine(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? 'Mac' : 'computer';
}

export function checkTitle(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? 'Check my Mac' : 'Check this computer';
}
