import { constants } from 'node:fs';
import { access, mkdir, open, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

export function patientDocumentPath(storageRoot, patientId, intakeId) {
  const root = resolve(storageRoot);
  const patientDirectory = resolve(root, 'patients', patientId);
  const filePath = resolve(patientDirectory, 'intake', `${intakeId}.pdf.enc`);
  const intakeDirectory = resolve(patientDirectory, 'intake');

  const intakeRelative = relative(root, intakeDirectory);
  const fileRelative = relative(intakeDirectory, filePath);
  if (!intakeRelative || intakeRelative.startsWith('..') || isAbsolute(intakeRelative)
    || !fileRelative || fileRelative.startsWith('..') || isAbsolute(fileRelative)) {
    throw new Error('Patient document path is invalid');
  }

  return { patientDirectory, intakeDirectory, filePath };
}

export async function preflightPatientDocumentStorage(storageRoot, options = {}) {
  const root = resolve(storageRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
  const metadata = await stat(root);
  if (!metadata.isDirectory()) throw new Error('Patient document storage is not a directory');

  const probe = resolve(root, `.write-probe-${process.pid}-${Date.now()}`);
  let handle;
  try {
    handle = await open(probe, 'wx', 0o600);
    await handle.writeFile('ok');
  } finally {
    if (handle) await handle.close();
  }

  const { unlink } = await import('node:fs/promises');
  await unlink(probe);

  if (options.requireMount && process.platform === 'linux') {
    const { readFile } = await import('node:fs/promises');
    const mountInfo = await readFile('/proc/self/mountinfo', 'utf8');
    const escapedRoot = root.replace(/\\/g, '\\').replace(/ /g, '\\040');
    if (!mountInfo.split('\n').some(line => {
      const fields = line.split(' ');
      return fields[4] === root || fields[4] === escapedRoot;
    })) {
      throw new Error(`Patient document storage is not mounted at ${root}`);
    }
  }

  return root;
}
