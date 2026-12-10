import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import CallSession from "@/models/CallSession";
import ChatConversation from "@/models/ChatConversation";
import { getActiveCallRoom } from "@/lib/comm/realtime-hub";
import { MeetLobbyClient } from "@/components/comm/MeetLobbyClient";

export const dynamic = "force-dynamic";

export default async function MeetRoomPage({
  params,
}: {
  params: Promise<{ roomCode: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    redirect("/login");
  }

  const { roomCode } = await params;
  const normalizedCode = roomCode.trim().toLowerCase();

  await dbConnect();
  const callSession = await CallSession.findOne({ roomCode: normalizedCode }).lean();

  if (!callSession) {
    return (
      <div className="mx-auto max-w-lg rounded-3xl border border-outline-variant/60 bg-stitch-surface p-8 text-center">
        <h1 className="text-lg font-bold text-on-surface">Meeting not found</h1>
        <p className="mt-2 text-sm text-on-surface-variant">
          No meeting room matches code <span className="font-mono">{normalizedCode}</span>.
        </p>
        <Link
          href="/dashboard/messages"
          className="mt-5 inline-flex rounded-2xl bg-stitch-primary px-4 py-2 text-xs font-semibold text-on-primary"
        >
          Back to Messages & Meet
        </Link>
      </div>
    );
  }

  // Enforce conversation privacy if call is bound to a conversation
  if (callSession.conversationId) {
    const isMember = await ChatConversation.exists({
      _id: callSession.conversationId,
      "participants.userId": session.user.id,
    });
    if (!isMember) {
      return (
        <div className="mx-auto max-w-lg rounded-3xl border border-outline-variant/60 bg-stitch-surface p-8 text-center">
          <h1 className="text-lg font-bold text-on-surface">Access restricted</h1>
          <p className="mt-2 text-sm text-on-surface-variant">
            Only members of this conversation can join this meeting room.
          </p>
          <Link
            href="/dashboard/messages"
            className="mt-5 inline-flex rounded-2xl bg-stitch-primary px-4 py-2 text-xs font-semibold text-on-primary"
          >
            Back to Messages & Meet
          </Link>
        </div>
      );
    }
  }

  const activeRoom = getActiveCallRoom(normalizedCode);

  return (
    <MeetLobbyClient
      roomCode={callSession.roomCode}
      callId={String(callSession._id)}
      title={callSession.title || "Manageo Instant Meet"}
      defaultMode={callSession.mode === "audio" ? "audio" : "video"}
      status={callSession.status}
      activeParticipantCount={activeRoom?.participants.length || 0}
    />
  );
}
