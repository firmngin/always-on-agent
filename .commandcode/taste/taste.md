# Taste

- Prefers a single implementation over parallel fallback/alternate ones — wants the upstream library (e.g. pi) to own the whole mechanism rather than keeping a hand-rolled second version alongside it. Confidence: 0.8
- Wants clean, quiet startup output: remove noisy or non-actionable warnings from server/CLI boot logs (e.g. Node ExperimentalWarning, "still using the default" warnings) rather than explaining them away, while keeping one-line docs/comments that stay understandable to a human. Confidence: 0.8
- Communicates in Indonesian and expects replies, explanations, and docs/comments in Indonesian. Confidence: 0.6
- Expects default project configs (Dockerfile/docker-compose templates, examples) to work out of the box without manual edits — e.g. service ports should be published/exposed by default instead of instructed to be added by hand, and prefers the plain form (`8787:8787`) over localhost-restricted mappings (`127.0.0.1:8787:8787`). Confidence: 0.7
- Does not want AI/assistant attribution in commits, commit messages, or PRs — remove `Co-authored-by` bot trailers and similar attribution rather than adding them. Confidence: 0.85
