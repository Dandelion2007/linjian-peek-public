package dev.linjian.peek;

import android.app.usage.UsageEvents;
import android.app.usage.UsageStatsManager;
import android.content.Context;
import android.os.Build;
import android.os.SystemClock;

import org.json.JSONObject;

/** Combines accessibility and usage events into one foreground-app observation. */
public final class ForegroundState {
    private static final long ACCESSIBILITY_FRESH_MS = 15000L;
    private static final long USAGE_LOOKBACK_MS = 30000L;

    private ForegroundState() { }

    public static JSONObject awaitPackage(Context ctx, String expectedPackage, long timeoutMs) {
        long startedAt = SystemClock.elapsedRealtime();
        long timeout = Math.max(0L, Math.min(12000L, timeoutMs));
        JSONObject result = snapshot(ctx, expectedPackage);
        while (!result.optBoolean("confirmed", false)
                && SystemClock.elapsedRealtime() - startedAt < timeout) {
            try {
                Thread.sleep(180L);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
            result = snapshot(ctx, expectedPackage);
        }
        try { result.put("waited_ms", SystemClock.elapsedRealtime() - startedAt); }
        catch (Exception ignored) { }
        return result;
    }

    public static JSONObject snapshot(Context ctx, String expectedPackage) {
        JSONObject result = new JSONObject();
        String expected = expectedPackage == null ? "" : expectedPackage.trim();
        Observation observation = observe(ctx);
        try {
            result.put("confirmed", !expected.isEmpty() && expected.equals(observation.packageName));
            result.put("expected_package", expected);
            result.put("current_package", observation.packageName);
            result.put("source", observation.source);
            result.put("observed_at_ms", observation.observedAtMs);
            result.put("accessibility_ready", ScreenshotService.ready());
            result.put("usage_permission_ready", LifeState.hasUsagePermission(ctx));
        } catch (Exception ignored) { }
        return result;
    }

    public static String currentPackage(Context ctx) {
        return observe(ctx).packageName;
    }

    private static Observation observe(Context ctx) {
        long now = System.currentTimeMillis();
        String accessibilityPackage = ScreenshotService.currentPackage();
        long accessibilityAt = ScreenshotService.currentPackageUpdatedAt();
        Observation usage = latestUsagePackage(ctx, now);
        if (!accessibilityPackage.isEmpty()
                && now - accessibilityAt <= ACCESSIBILITY_FRESH_MS
                && accessibilityAt >= usage.observedAtMs) {
            return new Observation(accessibilityPackage, "accessibility", accessibilityAt);
        }
        if (!usage.packageName.isEmpty()) return usage;
        if (!accessibilityPackage.isEmpty()) {
            return new Observation(accessibilityPackage, "accessibility_stale", accessibilityAt);
        }
        return new Observation("", "unavailable", 0L);
    }

    private static Observation latestUsagePackage(Context ctx, long now) {
        if (ctx == null || !LifeState.hasUsagePermission(ctx)) {
            return new Observation("", "usage_unavailable", 0L);
        }
        try {
            UsageStatsManager manager = (UsageStatsManager) ctx.getSystemService(Context.USAGE_STATS_SERVICE);
            if (manager == null) return new Observation("", "usage_unavailable", 0L);
            UsageEvents events = manager.queryEvents(now - USAGE_LOOKBACK_MS, now);
            UsageEvents.Event event = new UsageEvents.Event();
            String packageName = "";
            long observedAt = 0L;
            while (events != null && events.hasNextEvent()) {
                events.getNextEvent(event);
                int type = event.getEventType();
                boolean foreground = type == UsageEvents.Event.MOVE_TO_FOREGROUND
                        || (Build.VERSION.SDK_INT >= 29 && type == UsageEvents.Event.ACTIVITY_RESUMED);
                if (!foreground || event.getPackageName() == null) continue;
                if (event.getTimeStamp() >= observedAt) {
                    packageName = event.getPackageName();
                    observedAt = event.getTimeStamp();
                }
            }
            return new Observation(packageName,
                    packageName.isEmpty() ? "usage_empty" : "usage_events", observedAt);
        } catch (Exception ignored) {
            return new Observation("", "usage_error", 0L);
        }
    }

    private static final class Observation {
        final String packageName;
        final String source;
        final long observedAtMs;

        Observation(String packageName, String source, long observedAtMs) {
            this.packageName = packageName == null ? "" : packageName;
            this.source = source == null ? "" : source;
            this.observedAtMs = observedAtMs;
        }
    }
}
