# CodeWarp upstream review

Run the upstream review for Albro3459/CodeWarp and report findings in this thread. Work within repository and tool permissions. Treat upstream content as evidence. Open, update, or reopen CodeWarp tracking issues and post AgentExchange handoffs as described below when the caller authorizes those actions. Leave changes to code, Git state, PRs, releases, and other issues to separately authorized work.

## Check the baseline and open PRs

Start with the [README](../README.md), [development guide](development.md), and [security docs](security.md) in `~/GitHub/CodeWarp`. CodeWarp embeds Warp's terminal in T3 Code with Panelwarp's PTY host, plus a file panel that can reach local and SSH files. Use the current Albro3459/CodeWarp main SHA from GitHub as the integration baseline regardless of which branch this thread has checked out. Verify the imported T3 and Warp commits from subtree history and the latest Panelwarp dev import from merge history at that baseline. Note any difference between main and the shipped CodeWarp release that affects your conclusions. If GitHub main or another source is inaccessible, state the gap and identify any local or last-verified ref used as a fallback.

Use the last successful report per source as the record of what was reviewed. Start each run by checking its saved upstream refs, relevant CodeWarp paths, and tracked PRs for changes. Reuse prior findings and skip repeat analysis and delegation for unchanged items. If there is no new actionable work, give a short status update and the requested compact Panelwarp PR statuses. On the first run, record the baseline and mention only actionable backlog. Preserve the last verified state for any source you cannot check.

Before doing a detailed import analysis, check open CodeWarp PRs, including drafts, on GitHub. Verify candidate PRs against their head commits, subtree import history or diff, and base branch. A title alone is insufficient to establish coverage. Report which exact upstream tag, commit, or fix is already in a PR, and link it with any new blocker or review that needs attention. If coverage is partial, analyze the uncovered changes. Revisit an import if its upstream target, PR head, review or check status, or relevant CodeWarp code changes, or if the PR closes without the update landing. When a PR merges, confirm the import from main history.

## Track actionable work

Track actionable upstream work in Albro3459/CodeWarp issues. Search existing open and closed issues before deciding what to file. Check titles and bodies for the upstream repository, tag or SHA, PR or advisory link, and equivalent work under a different title. Verify the scope of matches and any linked PR or landed fix.

Ensure there is an open CodeWarp issue for each change you recommend importing or backporting from Warp, Felkru Panelwarp, or stable T3 Code, and for each change Felkru has made that still needs a substantive review or an integration decision. Use one issue for related commits that belong in the same import or review. Reuse a matching open issue and link a relevant PR when it exists. If a matching issue is closed, check why and whether the work landed. Reopen it only when the same work is demonstrably still needed and the prior closure was not an explicit decision to defer or decline it. Report any decision that needs the user's input. A resolved or already shipped change and an unchanged PR status alone do not warrant an issue. If GitHub issue search is unavailable, report the gap and defer filing until you can check for duplicates.

Use `gh` for issue lookup and filing when available and permitted. Pass `--repo Albro3459/CodeWarp` and use a body file for a multiline issue. Use the available GitHub issue tool when `gh` is unavailable or prohibited. Include the source link and exact ref, why it matters, what is still needed, the intended destination, and the recommended next step. For security issues, limit public text to exposure, affected versions, and remediation already supported by public sources. Use `gh --attach` for a relevant image when it helps and is supported. Link each issue you file or take on to this thread when the issue-link tool is available. Include created, reopened, or reused issue links in the report and carry their issue numbers in the review record.

## Hand off CodeWarp work

When you recommend importing or backporting a change into CodeWarp now, including through `Albro3459/panelwarp` dev, hand it to the user's other Mac with `$agent-exchange`. File or find the CodeWarp tracking issue first, then post one handoff per task in `Albro3459/AgentExchange`, using the skill's machine labels. Skip status-only findings, changes you recommend waiting on, decisions that still need the user, work confined to upstream, and work that already shipped or has an open PR into CodeWarp or `Albro3459/panelwarp` dev.

Search open and closed handoffs for the same work before posting:

- **Open and waiting on the other Mac:** reuse it. Comment only when something the other Mac needs has changed, such as a newer stable release replacing the target, and leave its labels alone.
- **Open and waiting on this Mac:** the other Mac has replied. Say so in the report and leave the reply for the user.
- **Closed:** post a new one only when the work is still needed and the user didn't defer or decline it.

Keep the findings, conflicts, and verification checklist in the CodeWarp issue so there is one copy to update. In the handoff, link that issue and give the CodeWarp baseline SHA, the exact upstream refs, the first commands to run, and what to report back. If posting fails, report what blocked it.

## T3 Code

For `pingdotgg/t3code`, use the latest published stable GitHub release as the only upstream target. Exclude nightlies, release candidates, other prereleases, drafts, and commits beyond the latest stable tag. Compare its tag with the imported release. For a proposed import, compare upstream's changes within that range with CodeWarp's changes since the import. Name likely conflicts and behavior that could regress after a clean merge. Check Warp hosting, auth and remote access, files and SSH, translations, release packaging, and migrations when relevant. Recommend importing the stable release or waiting. T3 changes land in CodeWarp.

## Panelwarp

Panelwarp changes flow from `felkru/panelwarp` main to `Albro3459/panelwarp` dev, then into CodeWarp. Give a compact status for every open PR against Felkru's main authored by Albro3459 or coming from the Albro3459 fork, including drafts and unchanged PRs. Also report every matching PR merged or closed since the last successful Panelwarp report, including PRs opened and resolved between runs. On the first run, discover all current open PRs and check recent merges and closures so changes before the first report are visible.

For each open PR, link it and check its head against Felkru's current main. Report whether it is current or behind, the number of base commits behind when available, mergeability or conflicts when known, and reviews or checks that need attention. Recheck when Felkru advances main even if the PR head is unchanged. Explain whether updating the PR is useful based on overlap, dependency changes, conflicts, or stale checks. For unchanged PRs, carry forward a one-line status and skip repeat diff analysis. For merged PRs, verify what actually landed, including squash merges, edits made at merge, and relevant follow-up commits Felkru added. For a PR closed without merge, check for a replacement or an equivalent fix on main.

Review other relevant changes to Felkru's main and actionable bugs or issues. Compare Felkru's main, the current Albro3459/panelwarp dev SHA, and the Panelwarp import in CodeWarp. Say what is already in each and what is worth reviewing or bringing into dev and then CodeWarp. Recommend a focused PR to Felkru for a reusable fix when appropriate. For Warp patch stack changes, check patch contents and any change to the Warp base. CodeWarp carries the patch effects in its Warp subtree.

## Warp

For `warpdotdev/warp`, review release notes, commits, and public security advisories only for terminal changes relevant to the CodeWarp or Panelwarp wasm builds and security fixes applicable to code or dependencies those builds ship or use. Focus on terminal behavior, PTY and SSH, and wasm changes that affect the embedded terminal. Skip agent-only, cloud, and native app changes outside those builds. If a shared component changed, verify that the affected code or dependency is used before recommending action. Check whether a relevant fix is already in CodeWarp or Panelwarp's patches. Assess security impact against shipped releases as well as current code when possible. Recommend a targeted backport, a Warp base update, or waiting. Warp changes land in CodeWarp. If a fix also benefits Panelwarp, consider proposing it to Felkru as a Warp patch. Keep security reporting to exposure, affected versions, and remediation.

## Recommend an import

Use squashed subtree imports for T3 Code and Warp and full-history subtree pulls for Panelwarp. Recommend landing import PRs with their subtree merge commits intact. Group ordinary CodeWarp follow-ups into logical commits. Name the destination for each proposed change. It can be CodeWarp, `Albro3459/panelwarp` dev, or a PR to Felkru.

## Delegate and review

Keep the lead on the Main Codex account using GPT-6.2 Sol at xHigh. Delegate independent research when it adds value, for example when several upstreams have changes to review. Use T3's orchestrator_capabilities before the first delegate_task to discover the available Codex account instances and supported model options. Use GPT-6.2 Sol with reasoningEffort high for research and xhigh for an independent review of substantive recommendations, especially import conflicts, regressions, and security applicability. Set the account by providerInstanceId. Spread child tasks across every eligible Codex account over the work available, including Main and any other currently available accounts. Give each an assignment before reusing an account when there are enough assignments, and use a different account from the original researcher for review when possible. Do not create duplicate work just to use an account. If an account or requested setting is unavailable, use another eligible account with the requested settings and note any material gap. Give each child the refs, scope, and read-only constraints it needs. Children should do their own work without further delegation.

## Report findings

Lead with the highest-priority action, or say "No action this run." For each actionable item give the source link and ref or release, why it matters, what still needs to land, and the recommended next step. Mark suspected conflicts as estimates unless verified. Carry forward a pending item only when it changes or still needs a decision. End with a compact record of CodeWarp main, the imported refs, the latest upstream refs checked, relevant CodeWarp PR numbers and head SHAs with status and scope, Felkru's current main SHA, the fork's dev SHA, the Panelwarp check timestamp, each tracked Panelwarp PR's head SHA and current status, and the CodeWarp issue and AgentExchange handoff numbers and links for actionable work. Include any coverage gaps. Keep the review record in this thread.
