# Running this project: a first-time maintainer's guide

For the person who owns the repository. It assumes you have never run an
open-source project. It covers what the words mean, what to do each time
something lands in your inbox, and what you are allowed to ignore.

## The short version

- **You are in charge.** Open source means people may read, use and copy the
  code. It does not mean you owe anyone a feature, an answer by Friday, or a
  merge.
- **Nothing reaches `main` unless you click Merge.** Strangers cannot change
  your project. They can only propose.
- **Three things arrive:** questions, bug reports, and proposed changes.
  Each has a short routine below.
- **Ten minutes, twice a week** is enough for a project this size.

## The words

| Word | What it means |
|---|---|
| **Repository (repo)** | The project's folder on GitHub, with its full history. |
| **`main`** | The official version of the code. |
| **Branch** | A private copy of `main` where a change is made without touching `main`. |
| **Commit** | One saved step of a change, with a message. |
| **Fork** | A stranger's own copy of your whole repo, on their account. They work there because they cannot write to yours. |
| **Pull request (PR)** | "Here is a branch; please pull it into `main`." It shows exactly what would change and is where the discussion happens. |
| **Review** | Reading a PR and commenting, approving, or asking for changes. |
| **Merge** | Accepting a PR. The change becomes part of `main`. |
| **CI (checks)** | Tests GitHub runs by itself on every PR. A green tick means they passed; a red cross means they did not. |
| **Issue** | A ticket: a bug report or a request. |
| **Discussion** | A forum thread, for questions and ideas that are not bugs. |
| **Release** | A numbered, downloadable version (v0.1.0) for people who just want to use it. |
| **Tag** | The label on the exact commit a release was built from. |
| **Maintainer** | You. |
| **Contributor** | Anyone who sends a PR. |
| **License** | The rules for what others may do with the code. |

## How your own work changes

Almost nothing changes, except that `main` is locked and you go through a
PR like everyone else.

1. Make a branch and do the work.
2. Push the branch and open a PR.
3. Wait for the checks to go green.
4. If the change can be heard or seen, do your rig walk and write the
   result in the PR.
5. Press **Squash and merge**. GitHub deletes the branch for you.

The PR is your notebook: what changed, why, and what you tested. Six months
from now that is where you will look.

Working with Claude Code, you can say "open a PR for this" and "merge it
when the checks pass", and it does steps 2, 3 and 5.

## Routine 1: someone asks a question

- Answer if you can, in a sentence or two. Link to the user guide rather
  than retyping it.
- If the same question comes twice, the user guide is missing something.
  Add it there; that is the real fix.
- If it was opened as an Issue but is really a question, use **Convert to
  discussion**.

## Routine 2: someone reports a bug

1. **Can you tell what happened?** The issue form asks for macOS, Live and
   release versions and the steps. If they are missing, ask once, and add
   the `needs-info` label.
2. **Can you make it happen yourself?** If yes, label it `bug`. If not, say
   so and ask for the journal file the user guide mentions.
3. **Decide:** fix it now, fix it later (leave it open), or not going to
   fix (say why, kindly, and close it).
4. Close any `needs-info` issue that gets no reply in about a month. It can
   always be reopened.

A closed issue is not an insult. An honest "I can't look at this" is better
than silence.

## Routine 3: someone sends a pull request

1. **First-time contributors:** GitHub holds their PR's checks until you
   press **Approve and run**. Look at the "Files changed" tab first. You are
   checking that the change does not do something odd in
   `.github/workflows/` or in scripts that run during tests. If it only
   touches ordinary code and docs, approve.
2. **Wait for the checks.** Red cross: ask them to fix it. You do not need
   to debug it for them.
3. **Read the change.** Ask yourself:
   - Do I want this feature in the project at all? You will be the one
     maintaining it after they leave.
   - Is it small enough to understand? If not, ask for it to be split.
   - Does it come with a test?
4. **Does it touch how Live behaves?** (The device, the bridge, the
   harness.) The automatic checks cannot open Live, so add the
   `needs-live-test` label and test it on your own machine:

   ```bash
   gh pr checkout 123
   ```

   ```bash
   npm run test:live:semantics
   ```

   Do a rig walk as well if the change can be heard. Write what you found
   on the PR.
5. **Decide.** Merge it, ask for changes, or decline. Declining is normal:
   "Thanks for this. It's not a direction I want to take the project, so
   I'm going to close it." No further reason is owed.
6. **Merge with Squash and merge**, and say thank you. Thanks is the only
   pay contributors get.

Never run a stranger's branch with Live open on a Set you care about. The
test tools quit Live without saving. Use the test Set.

Claude Code can do most of step 3 and 4 with you: "review PR 123" and
"check out PR 123 and run the semantics test".

## Routine 4: making a release

Users install from Releases, never from `main`, so `main` may be a little
rough between releases.

1. Make sure `main` is green and you have done a rig walk since the last
   audible change.
2. Pick the number. While the project is young use `0.x`:
   - `0.1.0` → `0.1.1` for fixes only;
   - `0.1.1` → `0.2.0` for new features or anything that changes how a
     saved plan behaves.
   Save `1.0.0` for when you would be comfortable with a stranger gigging
   on it.
3. Set `version` in `package.json`, add the release to `CHANGELOG.md`, and
   merge that.
4. Run the release tests (`npm run release:refresh`), then build the zip
   (`npm run release:zip`; it lands in `harness/out/release/`).
5. On GitHub: **Releases → Draft a new release**, create the tag, attach
   the zip (the device and the `template` folder), and write notes in plain
   words: what is new, what is fixed, and anything a user must do.
6. Publish.

## Things that can go wrong

**Something private was pushed.** A password, a key, a home folder path, a
real name.
- A key or password: **change it at the service first.** Assume it is
  compromised the moment it is public; deleting the commit does not undo
  that.
- Then remove it from the repo. Ask Claude Code or GitHub Support for help
  rewriting history; do not improvise this.
- GitHub's push protection blocks most keys before they land. Leave it on.

**Someone reports a security problem.** They should use the private
"Report a vulnerability" button, not a public issue. Reply that you have
seen it, fix it on a private branch, release, then publish the advisory.

**Someone is rude or demanding.** Point to the code of conduct once. If it
continues, lock the thread or block the account. You do not have to argue.

**A PR breaks `main` after merging.** Press **Revert** on the merged PR. It
opens a PR that undoes it. Merge that, then sort out the fix calmly.

**You are busy for two months.** That is fine. Pin an issue saying "away
until March". Projects do not die from slow replies; maintainers burn out
from guilt about them.

## Settings to leave alone

These were set on purpose when the repo went public:

- `main` requires a PR and green checks, and cannot be force-pushed.
- Secret scanning and push protection are on.
- First-time contributors need approval before checks run.
- Only the maintainer may change the built device and the Live Sets.

## Staying pseudonymous

- Commit only with the GitHub no-reply email address. Check with
  `git config user.email` on any new machine before the first commit.
- Screenshots and screen recordings show menu bars, file paths and window
  titles. Crop them.
- Do not paste terminal output that includes your home folder path into an
  issue or PR.
- Keep the old private repository private.

## A weekly ten minutes

1. Open the repo's **Issues** and **Pull requests** tabs.
2. Anything new: label it and reply with one line, even if the line is
   "thanks, I'll look at the weekend".
3. Anything waiting on someone else for a month: close it.
4. Anything green and reviewed: merge it.

That is the job.
