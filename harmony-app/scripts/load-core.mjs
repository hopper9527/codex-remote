import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

// Compile temporary copies only. ArkTS source imports stay compatible with DevEco.
export async function loadCore() {
  const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const sourceRoot = join(appRoot, 'entry/src/main/ets');
  const outputRoot = await mkdtemp(join(tmpdir(), 'codex-remote-contract-'));
  try {
    for (const relative of ['model/Types', 'services/ConnectionRules', 'services/DraftBook', 'services/BridgeClient']) {
      const source = await readFile(join(sourceRoot, relative + '.ts'), 'utf8');
      const javascript = stripTypeScriptTypes(source, { mode: 'strip' }).replace(
        /from\s+(['"])(\.[^'"]+)\1/g,
        (_match, quote, specifier) => `from ${quote}${specifier}.mjs${quote}`
      );
      const output = join(outputRoot, relative + '.mjs');
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, javascript, 'utf8');
    }
    const [rules, bridge] = await Promise.all([
      import(pathToFileURL(join(outputRoot, 'services/ConnectionRules.mjs')).href),
      import(pathToFileURL(join(outputRoot, 'services/BridgeClient.mjs')).href)
    ]);
    return { ...rules, ...bridge, cleanup: () => rm(outputRoot, { recursive: true, force: true }) };
  } catch (error) {
    await rm(outputRoot, { recursive: true, force: true });
    throw error;
  }
}

// Run the actual platform services against explicit, in-memory Harmony kit mocks.
// NativeTransport is included, so an unexpected import can never use networking.
export async function loadPlatformServices() {
  const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const sourceRoot = join(appRoot, 'entry/src/main/ets');
  const outputRoot = await mkdtemp(join(tmpdir(), 'codex-remote-platform-'));
  try {
    const files = ['model/Types.ts', 'services/ConnectionRules.ts', 'services/DraftBook.ts', 'services/BridgeClient.ts',
      'services/ClientController.ets', 'services/SecureCredentials.ets', 'services/NativeTransport.ets', 'services/ImageLoader.ts'];
    for (const relative of files) {
      const source = await readFile(join(sourceRoot, relative), 'utf8');
      const javascript = stripTypeScriptTypes(source, { mode: 'strip' })
        // Node's syntax stripper cannot infer that this ArkTS import is an interface.
        .replace(/import\s+\{\s*Transport,\s*/g, 'import { ')
        .replace(/from\s+(['"])(\.[^'"]+)\1/g,
          (_match, quote, specifier) => `from ${quote}${specifier}.mjs${quote}`)
        .replace(/from\s+(['"])@kit\.[^'"]+\1/g, "from '../harmony-mocks.mjs'");
      const output = join(outputRoot, relative.replace(/\.(?:ts|ets)$/, '.mjs'));
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, javascript, 'utf8');
    }
    await writeFile(join(outputRoot, 'harmony-mocks.mjs'),
      await readFile(join(appRoot, 'tests/harmony-mocks.mjs'), 'utf8'), 'utf8');
    const [controller, credentials, transport, bridge, mocks] = await Promise.all([
      import(pathToFileURL(join(outputRoot, 'services/ClientController.mjs')).href),
      import(pathToFileURL(join(outputRoot, 'services/SecureCredentials.mjs')).href),
      import(pathToFileURL(join(outputRoot, 'services/NativeTransport.mjs')).href),
      import(pathToFileURL(join(outputRoot, 'services/BridgeClient.mjs')).href),
      import(pathToFileURL(join(outputRoot, 'harmony-mocks.mjs')).href)
    ]);
    return { ...controller, ...credentials, ...transport, ...bridge, ...mocks,
      cleanup: () => rm(outputRoot, { recursive: true, force: true }) };
  } catch (error) {
    await rm(outputRoot, { recursive: true, force: true });
    throw error;
  }
}
