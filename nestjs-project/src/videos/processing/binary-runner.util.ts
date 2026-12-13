import { spawn } from 'node:child_process';

/** Captured from a non-zero exit — the tail is what the failure policy records. */
export class BinaryExecutionError extends Error {
  constructor(
    public readonly binary: string,
    public readonly exitCode: number | null,
    public readonly stderr: string,
  ) {
    super(
      `${binary} exited with code ${exitCode ?? 'none'}: ${stderr || 'no stderr output'}`,
    );
    this.name = 'BinaryExecutionError';
  }
}

/** Output that did not parse into the shape the caller needs. */
export class BinaryOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BinaryOutputError';
  }
}

/**
 * Runs a media binary directly, with no wrapper library (TD-08). The exit code
 * and stderr tail are preserved so the processor can record a real
 * `failure_reason` instead of a generic error.
 */
export function runBinary(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args);
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on('error', (error: Error) => {
      reject(new BinaryExecutionError(binary, null, error.message));
    });

    child.on('close', (code: number | null) => {
      if (code === 0) {
        resolve(stdout);

        return;
      }

      reject(new BinaryExecutionError(binary, code, stderr.trim()));
    });
  });
}
