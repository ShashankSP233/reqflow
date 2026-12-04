import path from "path";
import fs from "fs";

// Keep uploads in the API package, independent of the working directory PM2 uses.
export const UPLOADS_DIR = path.resolve(import.meta.dirname, "../../uploads");

export function findUploadFile(filename: string): string | undefined {
  if (!filename || path.basename(filename) !== filename) return undefined;

  const filePath = path.join(UPLOADS_DIR, filename);
  return fs.existsSync(filePath) ? filePath : undefined;
}
