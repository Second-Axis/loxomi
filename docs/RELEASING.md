# Releasing LM

A release is four things with one version, all made from one commit:

| Part | Where |
| --- | --- |
| Public commit | `main` of [Second-Axis/loxomi](https://github.com/Second-Axis/loxomi): one squashed commit per release, on top of the last one |
| Tag | `vX.Y.Z` on that commit |
| Mac app | `LM-X.Y.Z-arm64.dmg` and its `.sha256`, on the GitHub release |
| npm package | [`loxomi`](https://www.npmjs.com/package/loxomi), published by [`npm-publish.yml`](../.github/workflows/npm-publish.yml) when the GitHub release is published |

Development happens in a private repository. Its history is never pushed to the public one.

The owner approves each version once. The question names all four parts. Everything before step 5 is local and can be repeated.

## Steps

1. **Version.** Set `version` in `apps/desktop/package.json` and its lockfile, on `dev` and `main`. The Mac app and the npm package both read it.

2. **Public commit.** Make it in a new clone, at a path without your name, and don't push it (zsh, keep the braces):

   ```sh
   W=$(mktemp -d /tmp/lm-public.XXXX); cd "$W"
   git clone --no-local --single-branch --branch main <private-repository> src; cd src
   git fetch https://github.com/Second-Axis/loxomi.git main; PUB=$(git rev-parse FETCH_HEAD)
   sed -i '' 's#<repository-url>#https://github.com/Second-Axis/loxomi.git#g' README.md; git add README.md
   # GIT_AUTHOR_* and GIT_COMMITTER_*: your name and your GitHub noreply address
   C=$(git commit-tree "$(git write-tree)" -p "$PUB" -m "LM X.Y.Z: <summary>")
   git checkout -B main "$C"
   gitleaks git . --log-opts="-1 ${C}" --redact
   ```

   Then search the commit for private values: names, email addresses, hostnames, account and infrastructure ids. That list stays outside the repository.

3. **Mac app.** In that clone:

   ```sh
   bun install --frozen-lockfile
   (cd apps/factory-ui && npm ci --workspaces=false)
   cd apps/desktop && npm ci && bun scripts/build.ts --release
   for t in fresh override remote; do npm run e2e:builtin -- $t; done
   LM_E2E_OLDER_DMG=<an older release build> npm run e2e:builtin -- update
   LM_E2E_010_DMG=<the 0.1.0 release> npm run e2e:builtin -- from010
   ```

4. **npm package.** In that clone. This is a rehearsal of what the workflow does:

   ```sh
   bun apps/npm/build.ts --test-update <a higher version>
   apps/npm/scan.sh apps/npm/out/loxomi-X.Y.Z.tgz
   bun apps/npm/test/e2e.ts apps/npm/out/loxomi-X.Y.Z.tgz apps/npm/out/loxomi-<higher>.tgz
   ```

5. **Ask the owner once,** naming the version and the public commit, tag, Mac app and npm package. Before that, Test user has used this commit's LM.app like a person ([docs/TESTING.md](TESTING.md)). After the yes:

   ```sh
   git push https://github.com/Second-Axis/loxomi.git "${C}:refs/heads/main"
   gh release create vX.Y.Z <dmg> <dmg>.sha256 -R Second-Axis/loxomi --target "${C}" --title "LM X.Y.Z" --notes-file <notes>
   ```

   Creating the release makes the tag and starts the workflow. The workflow checks that the tag is `v` plus the package's version, that the commit is on `main` and that npm doesn't have the version. It builds and scans the package, installs it on a clean Mac, starts LM and gets an agent's reply. Only then does it publish. If any of that fails, nothing is published.

6. **Check.** `gh run watch -R Second-Axis/loxomi`, `npm view loxomi version`, and the download from the releases page.

To test the workflow without publishing, run `gh workflow run npm-publish.yml -R Second-Axis/loxomi`. It builds and tests `main`, and the publish job doesn't run.

## The first npm release

npm publishes from GitHub without a token (trusted publishing), but it can only be told to do so for a package that exists. So the first version is published by hand. The Mac app doesn't wait for it:

1. Until npm has the package, the public README doesn't offer it. Take **Install from npm** and the links to it out of README.md before step 2.
2. Do steps 2 to 4, push the commit, and create the release with the workflow off: `gh workflow disable npm-publish.yml -R Second-Axis/loxomi`, `gh release create …`, then `gh workflow enable npm-publish.yml -R Second-Axis/loxomi`.
3. The owner runs `npm login && npm publish <the package from step 4>`. npm asks for the sign-in and the second factor in the browser. The package comes from the same commit as the tag and the Mac app.
4. Push the README with **Install from npm** as a commit of its own, then run the workflow once by hand, as above, to see it pass on GitHub's machines.
5. Right before the next release, the owner connects npm to the workflow, on https://www.npmjs.com/package/loxomi/access under **Trusted Publisher**. npm drops the connection if nothing is published through it within 2 days.

   | Field | Value |
   | --- | --- |
   | Publisher | GitHub Actions |
   | Organization or user | `Second-Axis` |
   | Repository | `loxomi` |
   | Workflow filename | `npm-publish.yml` |
   | Environment name | leave it empty |
   | Allowed actions | tick `npm publish` |

   With npm 11.15 or later, this does the same: `npm trust github loxomi --file npm-publish.yml --repo Second-Axis/loxomi --allow-publish`. GitHub needs no setting.

## When something goes wrong

- **The workflow failed.** npm has nothing new. For a passing problem, `gh run rerun`. If the code must change, release the next patch version. Never move a tag.
- **A bad npm version.** `npm deprecate loxomi@X.Y.Z "<what to do instead>"` warns everyone who installs it. `npm unpublish loxomi@X.Y.Z` removes it, within 72 hours if no other package depends on it. After that, npm also wants fewer than 300 downloads in the last week and a single maintainer. A version number can never be used again.
- **A bad Mac app.** `gh release delete vX.Y.Z -R Second-Axis/loxomi`. The previous release becomes the latest one.
