import app from "./app";
import { logger } from "./lib/logger";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const appNoteDownloadKey = process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY;
if (appNoteDownloadKey && appNoteDownloadKey.length >= 32) {
  logger.info("AppNote requisition-download key loaded (value hidden)");
} else {
  logger.warn("AppNote requisition-download key is missing or shorter than 32 characters");
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
});
