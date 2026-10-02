# Community release checklist

1. Run `npm ci`, `npm test`, `npm audit`, `npm run verify:release`, and `npm run export:core` from a fresh checkout.
2. Start `npm start` and confirm the offline mock can create a project file after approval.
3. Verify that Git history, releases, and runtime exports contain no commercial Mac assets, customer data, or signing files.
4. Update the version and changelog. Tag only a reviewed, passing commit.
5. Community releases contain the free runtime export and Windows installer only. The paid Mac application is released from the private commercial repo.
6. The private downstream imports this exact tested revision through an upgrade PR. No private repository token is configured in this public repository.
7. To roll back, choose a previously tested release; the commercial repo changes its pinned source through a reviewed PR.

The repository begins with fresh community-only history. Making this repo public is a separate launch gate after the public/private content audit.
