import { ApiError, array, integer, type JSONObject, object, readJSON, type Route, string, uuid } from "../http.ts";
import { decodeDevice } from "./device.ts";
import type { Mutation } from "./mutations.ts";
import { type SyncRequest, sync } from "./service.ts";
import { type SnapshotRequest, snapshot } from "./snapshot.ts";

export const syncRoutes: Route[] = [
  {
    method: "POST",
    path: "/v1/sync",
    auth: "verified",
    failureMessage: "synchronization could not be completed",
    handler: async ({ request, env, config, user }) => {
      const body = await readJSON(request, (value) => decodeSyncRequest(value, config.maxSyncMutations));
      const slim = usesSlimPayloads(request.headers.get("X-Sync-Protocol"));
      return Response.json(await sync(env.DB, config, user.userId, body, slim));
    },
  },
  {
    method: "POST",
    path: "/v1/snapshot",
    auth: "verified",
    failureMessage: "snapshot could not be completed",
    handler: async ({ request, env, config, user }) => {
      const body = await readJSON(request, decodeSnapshotRequest);
      return Response.json(await snapshot(env.DB, config, user.userId, body));
    },
  },
];

/** Protocol v2 and later. Anything but an integer means version 1. */
function usesSlimPayloads(header: string | null): boolean {
  return /^\+?\d+$/.test(header ?? "") && Number(header) >= 2;
}

function decodeSyncRequest(value: JSONObject, maxMutations: number): SyncRequest {
  const body = object(value, ["cursor", "device", "mutations", "limit"]);
  const mutations = array(body, "mutations");
  // Before decoding, because a body of empty objects would otherwise expand to a large part of the isolate's memory.
  if (mutations.length > maxMutations) {
    throw new ApiError(400, "too_many_mutations", `at most ${maxMutations} mutations are allowed`);
  }
  return {
    cursor: integer(body, "cursor"),
    device: decodeDevice(body),
    mutations: mutations.map(decodeMutation),
    limit: integer(body, "limit"),
  };
}

function decodeMutation(value: unknown): Mutation {
  const mutation = object(value, ["id", "entity", "entity_id", "operation", "base_version", "data"]);
  return {
    id: uuid(mutation, "id"),
    entity: string(mutation, "entity"),
    entityId: uuid(mutation, "entity_id"),
    operation: string(mutation, "operation"),
    baseVersion: integer(mutation, "base_version"),
    data: mutation.data,
  };
}

function decodeSnapshotRequest(value: JSONObject): SnapshotRequest {
  const body = object(value, ["device", "cursor", "after_id", "entity", "page_size"]);
  return {
    device: decodeDevice(body),
    cursor: integer(body, "cursor"),
    afterId: uuid(body, "after_id"),
    entity: string(body, "entity"),
    pageSize: integer(body, "page_size"),
  };
}
