import type { ValueTransformer } from 'typeorm';

/**
 * PostgreSQL `bigint` columns are returned as strings by the driver. The domain
 * treats `size_bytes`/`part_size` as numbers — every value this phase handles is
 * far below 2^53 — so the transformer converts at the boundary instead of
 * leaking strings into the API contract.
 */
export const bigintNumberTransformer: ValueTransformer = {
  to: (value: number | null) => value,
  from: (value: string | null) =>
    value === null || value === undefined ? null : Number(value),
};

/** Same boundary conversion for `numeric` columns such as `duration_seconds`. */
export const numericNumberTransformer: ValueTransformer = {
  to: (value: number | null) => value,
  from: (value: string | null) =>
    value === null || value === undefined ? null : Number(value),
};
