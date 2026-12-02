// Loaded with --import: writes every module the process resolves to $RECORD_FILE, one per line.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    appendFileSync(process.env.RECORD_FILE, `${result.url}\n`);
    return result;
  },
});
