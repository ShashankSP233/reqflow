import path from "path";

// Keep uploaded files beside the API package so the storage location does not
// change when PM2 is started from a different working directory.
export const UPLOADS_DIR = path.resolve(
  process.env["REQFLOW_UPLOADS_DIR"] ?? path.join(import.meta.dirname, "../../uploads"),
);
