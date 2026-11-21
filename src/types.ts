export type MutationOperatorKind =
  | "BOUNDARY"
  | "EQUALITY"
  | "LOGICAL"
  | "BOOLEAN"
  | "ARITHMETIC"
  | "CONDITIONAL"
  | "EARLY_RETURN";

export interface FileDiffHunk {
  filePath: string;
  changedLines: Set<number>;
}

export interface Mutant {
  id: number;
  filePath: string;
  line: number;
  operator: MutationOperatorKind;
  original: string;
  replacement: string;
  lineText: string;
  mutatedLineText: string;
}

export type MutantStatus = "KILLED" | "SURVIVED" | "TIMEOUT";

export interface MutantRunResult {
  mutant: Mutant;
  status: MutantStatus;
  durationMs: number;
}

export interface MutationReport {
  range: string;
  testCmd: string;
  baselineMs: number;
  durationMs: number;
  totalMutants: number;
  killed: number;
  survived: number;
  timedOut: number;
  mutationScore: number;
  results: MutantRunResult[];
}
