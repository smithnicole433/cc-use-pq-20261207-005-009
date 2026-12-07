import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

for (const directory of ['bin', 'desk', 'exchange', 'tests']) {
  for (const file of readdirSync(directory).filter((name) => name.endsWith('.js'))) {
    const result = spawnSync(process.execPath, ['--check', join(directory, file)], { stdio: 'inherit' });
    if (result.status !== 0) {
      process.exit(result.status || 1);
    }
  }
}
console.log('JavaScript syntax verified');
