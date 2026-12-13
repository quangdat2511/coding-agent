import { diagnostic } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import type { ModelsArgs } from "./models-args.ts";
import type { CredentialSnapshot } from "./run-config.ts";

interface PrintModelsOptions {
  readonly args: ModelsArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentials: CredentialSnapshot;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export async function printModels({ stderr }: PrintModelsOptions): Promise<ExitCode> {
  // CDA-376 supplies the composed listing through this command boundary.
  stderr(diagnostic("model listing is not available in this build"));
  return 2;
}
