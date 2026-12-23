// Bundler-only stub for the optional S3 helper in unzipper (Open.s3), which we never use.
// unzipper >=0.12 requires "@aws-sdk/client-s3" unconditionally, which esbuild cannot
// resolve. exceljs (write-only) never reaches that path; fail loudly if it ever does.
const unsupported = () => {
  throw new Error("@aws-sdk/client-s3 is not bundled in the Worker; unzipper S3 sources are unsupported.");
};
export class GetObjectCommand { constructor() { unsupported(); } }
export class HeadObjectCommand { constructor() { unsupported(); } }
export class S3Client { constructor() { unsupported(); } }
