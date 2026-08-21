import { existsSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';

export const existsDir = async (p: string): Promise<boolean> => {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
};

export const existsDirSync = (p: string): boolean => {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
};
