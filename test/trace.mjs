// Sample traces are not in the repository: a test takes one from its argument or ~/Downloads, and skips when it is missing.
import { existsSync } from 'node:fs';

export function trace(name) {
  const file = process.argv[2] || `${process.env.HOME}/Downloads/${name}`;
  if (existsSync(file)) return file;
  console.log(`skipped: ${file} not found`);
  process.exit(0);
}
