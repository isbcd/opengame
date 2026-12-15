# Verify a daily QA deployment

Use this checklist for a change targeting an open `daily/YYMMDD` branch. The date is the acceptance day in Beijing time. Confirm the branch and its cutoff with the release owner before merging. A merge into the daily branch does not publish a production release.

1. Record the currently deployed commit and the three image digests for the API, media worker and render worker. Check that the environment belongs to the intended QA lane.
2. After the PR merges, copy the resulting commit from the **target branch**. A squash merge creates a new commit, so the PR head is not the expected build revision.
3. Find the build for that commit and check that all three images report the same source revision. If another PR lands during the build, follow the latest branch tip and verify that it includes the change.
4. Wait for the lane to report a healthy deployment. Match its release and observed API digest to the build, then check both workers. A successful build alone does not establish which version is serving requests.
5. Open the lane in a browser, sign in, refresh, and exercise the changed behavior. Record the PR, tested commit, deployment, time and result together. Keep credentials and login callback parameters out of evidence.

If the branch freezes, the release is stale, or the shared test environment was targeted unexpectedly, stop acceptance and report the mismatch to the release owner. Do not use a manual deployment as proof that the automatic update worked.
