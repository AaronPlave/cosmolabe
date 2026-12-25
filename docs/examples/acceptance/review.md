<!-- Invented example for docs/development-workflow.md. The gate's tests read this file. -->

/acceptance review accept {{head}} {{target}}
Criteria: A1 pass, A2 pass, A3 pass, A4 pass, A5 post-merge
Blockers: None
Evidence gaps: No comparison with measured signal delay; the PR does not claim one.
Human test: Open `cassini-soi`, select Cassini, scrub into the gap and check that the row reads "no data".

Out of scope: round-trip light time could be a separate issue.
