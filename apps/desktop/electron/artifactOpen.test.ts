import { describe, expect, it } from "vitest";

import {
  artifactOpenUrl,
  parseArtifactOpenUrl,
  safeArtifactFileName,
} from "./artifactOpen";

describe("artifact desktop open URL", () => {
  it("round-trips run/artifact ids and rejects other schemes/hosts/paths", () => {
    const url = artifactOpenUrl("01J8ZQ5R0N7W9Y8X6V4T2S0K1R", "01J8ZQ5R0N7W9Y8X6V4T2S0K2A");
    expect(url).toBe(
      "aether-artifact-open://preview/01J8ZQ5R0N7W9Y8X6V4T2S0K1R/01J8ZQ5R0N7W9Y8X6V4T2S0K2A",
    );
    expect(parseArtifactOpenUrl(url)).toEqual({
      workflowRunId: "01J8ZQ5R0N7W9Y8X6V4T2S0K1R",
      artifactId: "01J8ZQ5R0N7W9Y8X6V4T2S0K2A",
    });
    for (const invalid of [
      "https://preview/run/artifact",
      "aether-artifact-open://other/run/artifact",
      "aether-artifact-open://preview/run",
      "aether-artifact-open://preview/run/artifact/extra",
      "aether-artifact-open://preview/run/artifact?path=C:/secret",
      "aether-artifact-open://preview/../artifact",
      "not a url",
    ]) {
      expect(parseArtifactOpenUrl(invalid), invalid).toBeNull();
    }
  });

  it("sanitizes artifact names into safe single file names", () => {
    expect(safeArtifactFileName("reports/周报:最终?.pdf")).toBe("周报_最终_.pdf");
    expect(safeArtifactFileName("..\\..\\evil.txt")).toBe("evil.txt");
    expect(safeArtifactFileName("   ")).toBe("artifact");
    expect(safeArtifactFileName("x".repeat(300)).length).toBeLessThanOrEqual(180);
  });
});
