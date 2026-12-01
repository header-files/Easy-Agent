/** Immutable, content-addressed binary or large-text payload. */
export interface ArtifactReference {
  readonly id: string;
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;
}
