// Only the FlyRaudah production service. Explicit Railway variables take precedence.
if (
  process.env.RAILWAY_ENVIRONMENT_ID === "d09b2175-d056-446c-b745-613810f44dd2" &&
  process.env.RAILWAY_SERVICE_ID === "ab8ab5b1-43f4-4597-9d3e-91a9ec65dbf1"
) {
  process.env.PACKAGE_REMINDERS ??= "staged";
  // Keep this cutoff fixed across deploys so existing accounts stay grandfathered.
  process.env.PACKAGE_FOLLOWUPS_FROM ??= "2026-12-28T02:40:00Z";
}
