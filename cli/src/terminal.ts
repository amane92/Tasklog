import { createInterface } from 'node:readline';
import { UsageError } from '../../spec/client.ts';
import { fetchFrom, httpTransport } from './http.ts';
import type { Io } from './io.ts';

/** Reads an answer without echoing it, for an API key typed or pasted at the terminal. */
function askHidden(question: string): Promise<string> {
  const { stdin } = process;
  process.stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let answer = '';
    const finish = (settle: () => void) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      settle();
    };
    function onData(chunk: string) {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(() => resolve(answer));
        if (char === '\u0003') return finish(() => reject(new UsageError('中止しました')));
        answer = char === '\u007f' || char === '\b' ? answer.slice(0, -1) : answer + char;
      }
    }
    stdin.on('data', onData);
  });
}

async function ask(text: string, hidden = false): Promise<string> {
  const question = printable(text, true);
  if (hidden) return askHidden(question);
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await new Promise((resolve) => prompt.question(question, resolve));
  } finally {
    prompt.close();
  }
}

/**
 * Text from the server as the terminal should show it: control characters (escape sequences, carriage returns)
 * become U+FFFD, so a title or a file name cannot move the cursor, clear lines or write the clipboard. Tabs and
 * line breaks stay. JSON output has no raw C0 characters to replace; C1 characters are replaced only on a terminal.
 */
export function printable(text: string, terminal: boolean): string {
  return text.replace(/[^\P{Cc}\t\n]/gu, (char) => (terminal || char.charCodeAt(0) < 0x80 ? '\ufffd' : char));
}

/** The real terminal, file system and network. */
export function terminalIo(): Io {
  // A reader that stops early, such as `head`, closes the pipe: that ends the output, not the command, in error.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
    process.exit(0);
  });
  return {
    env: process.env,
    out: (text) => void process.stdout.write(`${printable(text, Boolean(process.stdout.isTTY))}\n`),
    err: (text) => void process.stderr.write(`${printable(text, Boolean(process.stderr.isTTY))}\n`),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    async readInput() {
      let text = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) text += chunk as string;
      return text;
    },
    inputLines: () => createInterface({ input: process.stdin, crlfDelay: Infinity }),
    ask,
    connect: httpTransport,
    fetch: fetchFrom,
  };
}
