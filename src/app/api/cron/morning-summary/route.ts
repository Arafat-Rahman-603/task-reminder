export const dynamic = 'force-dynamic';
import { NextResponse } from "next/server";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import Task from "@/models/Task";
import Routine from "@/models/Routine";
import { Notification } from "@/models/Notification";
import { sendPushNotification } from "@/lib/notifications/firebase-server";
import { verifyCronSecret } from "@/lib/security-server";

export async function GET(req: Request) {
  try {
    const authError = verifyCronSecret(req);
    if (authError) {
      return authError;
    }

    await dbConnect();
    
    // Find users who have notifications enabled
    const users = await User.find({ "preferences.notificationSettings.taskReminders": { $ne: false } }).lean();
    
    let sentCount = 0;
    
    for (const user of users) {
      // Check timezone safely
      let tz = user.preferences?.timezone || "UTC";
      let parts: Intl.DateTimeFormatPart[];
      try {
        const formatter = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false });
        parts = formatter.formatToParts(new Date());
      } catch {
        tz = "UTC";
        parts = new Intl.DateTimeFormat('en-US', { timeZone: "UTC", hour: 'numeric', hour12: false }).formatToParts(new Date());
      }
      const hourPart = parts.find(p => p.type === 'hour');
      const currentHour = hourPart ? parseInt(hourPart.value, 10) : new Date().getUTCHours();
      
      // Send at 8 AM local time
      if (currentHour === 8) {
        const todayStr = new Date().toLocaleDateString("en-CA", { timeZone: tz });
        const summaryId = `morning_summary_${user._id}_${todayStr}`;
        
        const existingNotif = await Notification.findOne({
          userId: user._id,
          type: "MORNING_SUMMARY",
          "metadata.idempotencyKey": summaryId,
        });
        
        if (!existingNotif) {
          const now = new Date();
          const startOfDay = new Date(now);
          startOfDay.setUTCHours(0,0,0,0);
          const endOfDay = new Date(now);
          endOfDay.setUTCHours(23,59,59,999);
          
          const tasksToday = await Task.countDocuments({
            userId: user._id,
            status: { $ne: "Completed" },
            dueDate: { $gte: startOfDay, $lte: endOfDay }
          });
          
          const routinesToday = await Routine.countDocuments({
            userId: user._id,
            isActive: true
          });
          
          if (tasksToday > 0 || routinesToday > 0) {
            const title = `Good Morning! ☀️`;
            const body = `You have ${tasksToday} tasks and ${routinesToday} routines scheduled for today. Have a great day! [${todayStr}]`;
            
            await Notification.create({
              userId: user._id,
              type: "MORNING_SUMMARY",
              title,
              body,
              url: "/dashboard",
              status: "SENT",
              sentAt: new Date(),
              metadata: {
                idempotencyKey: summaryId,
                priority: "normal",
              },
            });
            
            await sendPushNotification({ userId: user._id.toString(), title, body, url: "/dashboard" });
            sentCount++;
          }
        }
      }
    }

    return NextResponse.json({ success: true, sentCount });
  } catch (error: unknown) {
    console.error("Morning summary cron error:", error);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : "Morning summary error" }, { status: 500 });
  }
}


