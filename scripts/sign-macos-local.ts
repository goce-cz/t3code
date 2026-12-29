import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

// A fork without an Apple certificate signs every build with one self-signed certificate, so macOS
// sees each build as the same app and the keychain asks for access once instead of per build.
export default async function sign(options: SignOptions): Promise<void> {
  const identity = process.env.T3CODE_MAC_LOCAL_SIGN_IDENTITY;
  if (!identity) throw new Error("T3CODE_MAC_LOCAL_SIGN_IDENTITY is not set.");
  const optionsForFile = options.optionsForFile;
  await signApplication({
    ...options,
    identity,
    // A self-signed certificate is never "valid" to `security find-identity -v`.
    identityValidation: false,
    batchCodesignCalls: true,
    // Without a team id, library validation under the hardened runtime rejects the native modules.
    optionsForFile: (...args) => ({ ...optionsForFile?.(...args), hardenedRuntime: false }),
  });
}
