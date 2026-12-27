import os from 'node:os';
import path from 'node:path';

// The content apps sit next to this repo in studio/apps.
const apps = path.join(os.homedir(), 'Documents/GitHub/studio/apps');

export const soccaRepo = (explicit?: string) => explicit ?? process.env.SOCCA_DIR ?? path.join(apps, 'socca');
/** The physics clips and the weekly loop (once called `tiktok`, hence TIKTOK_DIR). */
export const physicsRepo = (explicit?: string) => explicit ?? process.env.TIKTOK_DIR ?? path.join(apps, 'physics');
/** The shared posting tool, which also reads the sites' numbers. */
export const crosspost = path.join(apps, '../posting/crosspost.py');
export const i80Repo = path.join(apps, 'i80things');
