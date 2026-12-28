# Security policy

## Report a vulnerability

Please report security problems privately, not in a public issue or pull request.

**[Report a vulnerability](https://github.com/sakibhasandev/flaremail/security/advisories/new)** on GitHub. Only you and the maintainer can see the report. You need a GitHub account.

Please include:

- What someone could do with the problem, and what they need first: nothing, a mailbox, an app password, an API key, or admin rights.
- The steps to reproduce it, or a proof of concept.
- The version (**Admin → Overview**), and which part is affected: the web inbox, the API, the proxy, setup or updates.

Leave out real tokens, app passwords, addresses and mail. If you found a secret that belongs to someone else, say where it is, not what it is.

## What happens next

The maintainer replies in the report, and works out the problem and the fix with you there. The fix goes out in a new release, followed by a public advisory that credits you, unless you would rather not be named. Please keep the details private until then.

flaremail is a free project without a bug bounty.

## Supported versions

Only the [latest release](https://github.com/sakibhasandev/flaremail/releases/latest) gets security fixes. There are no fixes for older versions, so please update first and check that the problem is still there.

If you run flaremail, turn on [automatic updates](README.md#5-turn-on-automatic-updates), which bring in a new release within about a day. When a release changes the proxy, also click **Update proxy** under **Admin → Mail apps**.

## What counts

Anything in this repository: the Worker and its API, the web inbox, the mail app proxy, setup, the update workflow and scripts, and the install counter. These matter most:

- Reading, changing or sending mail in a mailbox you have no access to.
- Signing in as someone else, or gaining rights you were not given.
- Access that keeps working after it was revoked.
- Taking over a deployment, or getting its Cloudflare API token.
- Mail that runs scripts in the web inbox, or loads remote images before the reader allows them.
- Mail that makes an AI feature or a connected agent reach past the mailbox it was given.

[Section 9 of the system design](docs/system-design.md#9-security) describes how flaremail protects these, and the limits it already knows about. A way around a protection described there is worth reporting. A limit it already states is not a vulnerability, though ideas for improving it are welcome in an [issue](https://github.com/sakibhasandev/flaremail/issues).

Please report these elsewhere:

- **Problems in Cloudflare itself**, such as Access, Workers or Email Routing: [to Cloudflare](https://www.cloudflare.com/disclosure/).
- **Problems in a dependency**: to that project. If flaremail's use of it puts mail or accounts at risk, report that here too.
- **Problems with one person's deployment**, such as a leaked password or spam sent from it: to whoever runs it. The flaremail project has no access to anyone's deployment.

## Testing

Test on a deployment of your own, or [on your computer](CONTRIBUTING.md#run-it-locally), with mailboxes and mail that are yours. Please don't test on other people's deployments, and don't flood the install counter at `flaremail.sakibhasan.dev`, which is a live service.
