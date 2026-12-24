# OpenDesign Explore HTML workflow

## Publish in Studio

Prepare a standalone HTML file, folder or ZIP and open **Upload & Publish HTML** in Explore. Preview the draft, choose its visibility, and ask the user to confirm publication in Studio. Manage submissions and withdrawals in Studio as well.

Wait for moderation when automated checks cannot finish. Private snapshots are unavailable on the anonymous share host.

## Read in Pilot

Check the session's tool list before making a call. These read operations are available in cloud Pilot sessions that expose the corresponding targets.

- Use `opendesign_catalog` with `kind="html_community"` and `action="search"` or `action="list"` to browse creations. Use `action="get"` with an `id` to read details.
- Use `opendesign_publish` with `target="html_community"` and `action="list"` for the account's publications. Use `action="status"` with `params.submissionId` to inspect a submission.

External clients should use the tools advertised by their own connection and direct the user to Studio for HTML publishing.
