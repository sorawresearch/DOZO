// Imported scores retain the publisher's native units and never inherit curated protocol verification.
export type ImportSpec = {
  label: string;
  protocol: string;
  metric: string;
  unit: string;
  model_column: string;
  score_column: string;
  higher_is_better: boolean;
};

export type ImportConfig = {
  upload_bytes: number;
  upload_pdf_bytes: number;
  example: ImportSpec & {source_url: string};
};

export type ImportedBoard = ImportSpec & {
  id: string;
  source_url: string;
  kind: "file" | "url";
  sha256: string;
  revision: number;
  updated_at: number;
  checked_at: number;
  last_error: string | null;
  created_by: string;
  submission_kind?: "published_claim" | "evaluation_run";
  mapping: Record<string, string>;
  total_rows?: number;
  rows: {base_model?: string; source_cells?: Record<string,string | number>; name: string; model: string | null; value: number; rank: number; reported_value?: string; receipt?: string; publisher_url?: string; publisher_verified?: boolean}[];
  unscored_names: string[]; unscored_cells?: Record<string, Record<string, string | number>>;
};

export const snapshotUrl = (board: ImportedBoard) =>
  "/api/arena/imports/" + encodeURIComponent(board.id) + "/snapshot/" + encodeURIComponent(board.sha256);
