import {
  AccessToken,
  DataPacket_Kind,
  RoomConfiguration,
  RoomServiceClient,
  TrackSource,
} from "livekit-server-sdk";
import type { AppConfig } from "../../config/env.js";
import type { PublicUser } from "../user/user.model.js";
import { HttpError } from "../../shared/errors.js";
export interface JoinCredentials {
  token: string;
  serverUrl: string;
  roomId: string;
}
export interface RoomProvisioner {
  createRoom(options: {
    name: string;
    maxParticipants: number;
    emptyTimeout: number;
  }): Promise<{ maxParticipants: number }>;
  listParticipants(
    room: string,
  ): Promise<
    { identity: string; tracks?: { sid: string; source: TrackSource }[] }[]
  >;
  removeParticipant?(
    room: string,
    identity: string,
    options?: { revokeTokenTs?: bigint },
  ): Promise<unknown>;
  mutePublishedTrack?(
    room: string,
    identity: string,
    trackSid: string,
    muted: boolean,
  ): Promise<unknown>;
  sendData?(
    room: string,
    data: Uint8Array,
    kind: DataPacket_Kind,
    options: { destinationIdentities: string[]; topic: string },
  ): Promise<unknown>;
}
export function liveKitService(
  config: AppConfig,
  provisioner?: RoomProvisioner,
) {
  return async (
    meeting: { roomId: string; maxParticipants: number },
    user: PublicUser,
  ): Promise<JoinCredentials> => {
    if (!config.livekit)
      throw new HttpError(
        503,
        "LiveKit is not configured. Ask the host to configure the server.",
      );
    const { url, apiKey, apiSecret } = config.livekit;
    try {
      const rooms =
        provisioner ??
        new RoomServiceClient(url.replace(/^ws/, "http"), apiKey, apiSecret, {
          requestTimeout: 8,
          failover: false,
        });
      const room = await rooms.createRoom({
        name: meeting.roomId,
        maxParticipants: meeting.maxParticipants,
        emptyTimeout: 300,
      });
      // Request LiveKit's admission limit and reject inconsistent configuration.
      if (room.maxParticipants !== meeting.maxParticipants)
        throw new Error(
          "LiveKit room capacity does not match the persisted meeting.",
        );
      // Give an authoritative full-room response before issuing a token. Keep the
      // LiveKit limit for simultaneous joins; the configured provider must honor it.
      const participants = await rooms.listParticipants(meeting.roomId);
      if (
        participants.length >= meeting.maxParticipants &&
        !participants.some((participant) => participant.identity === user.id)
      ) {
        throw new HttpError(
          409,
          `This meeting is full (${meeting.maxParticipants} participants). Try again after someone leaves.`,
        );
      }
      const token = new AccessToken(apiKey, apiSecret, {
        identity: user.id,
        name: user.displayName,
        ttl: "60s",
      });
      // Carry the same limit through join-time room creation/configuration as provisioning.
      token.roomConfig = new RoomConfiguration({
        maxParticipants: meeting.maxParticipants,
        emptyTimeout: 300,
      });
      token.addGrant({
        roomJoin: true,
        room: meeting.roomId,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
        roomAdmin: false,
        roomCreate: false,
        roomRecord: false,
      });
      return {
        token: await token.toJwt(),
        serverUrl: url,
        roomId: meeting.roomId,
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "LiveKit is unavailable. Please retry later.");
    }
  };
}
