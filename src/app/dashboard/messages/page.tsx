import { Suspense } from "react";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import mongoose from "mongoose";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import ChatConversation from "@/models/ChatConversation";
import { hydrateConversationDTOs } from "@/lib/comm/server-helpers";
import { ensureWorkspaceTeamChannels } from "@/lib/comm/team-sync";
import { MessengerWorkspace } from "@/components/comm/MessengerWorkspace";

export const dynamic = "force-dynamic";

export default async function MessagesPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    redirect("/login");
  }

  await dbConnect();
  const userId = session.user.id;
  try {
    await ensureWorkspaceTeamChannels(userId);
  } catch {
    // Non-fatal fallback
  }
  const myObjId = new mongoose.Types.ObjectId(userId);

  const convs = await ChatConversation.find({ "participants.userId": myObjId })
    .sort({ lastMessageAt: -1 })
    .limit(80)
    .lean();

  const initialConversations = await hydrateConversationDTOs(
    convs as unknown as Array<Record<string, unknown>>,
    userId
  );

  initialConversations.sort((a, b) => {
    const aPinned = Boolean(a.participants.find((p) => p.userId === userId)?.pinned);
    const bPinned = Boolean(b.participants.find((p) => p.userId === userId)?.pinned);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
  });

  return (
    <Suspense fallback={<div className="p-6 text-sm text-on-surface-variant">Loading Messages & Meet...</div>}>
      <MessengerWorkspace initialConversations={initialConversations} />
    </Suspense>
  );
}
