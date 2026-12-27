import os from 'node:os';
import path from 'node:path';

// The content apps sit next to this repo in studio/apps.
const apps = path.join(os.homedir(), 'Documents/GitHub/studio/apps');

export const soccaRepo = (explicit?: string) => explicit ?? process.env.SOCCA_DIR ?? path.join(apps, 'socca');
/** The physics clips and the weekly loop (once called `tiktok`, hence TIKTOK_DIR). */
export const physicsRepo = (explicit?: string) => explicit ?? process.env.TIKTOK_DIR ?? path.join(apps, 'physics');
export const i80Repo = path.join(apps, 'i80things');
