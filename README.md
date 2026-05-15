# Gmail Rescue

finds important emails buried in Spam, Promotions, Updates,
and Social, then moves them to your Primary inbox and alerts you.

## Setup

1.  Go to https://script.google.com and create a new project
2.  Paste this entire file in as Code.gs
3.  Fill in the CONFIG block below
4.  Run `setup()` once (authorize when prompted)
5.  Run `installTrigger()` once to schedule it every 5 minutes
6.  Done — it'll run automatically forever

To stop: run `uninstallTrigger()`
To test without sending alerts: set CONFIG.dryRun = true
