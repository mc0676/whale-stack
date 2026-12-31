/**
 * Offline mock services and reference plugins for the three R6 Bilibili domains
 * (dm, browse, social). Uses strictly abstract scalar tokens and in-memory state.
 */

export function createMockBiliServices() {
  const calls = [];
  const sideEffects = [];

  const dmThreads = new Map([
    ['bili:owner', [
      { id: 'dm-msg-owner-1', senderId: 'owner-uid', text: 'owner-dm-hello', receipt: 'confirmed' },
      { id: 'dm-msg-owner-2', senderId: 'owner-uid', text: 'owner-dm-followup', receipt: 'confirmed' },
    ]],
    ['bili:peer:peer-a', [
      { id: 'dm-msg-peera-1', senderId: 'peer-a', text: 'peera-dm-hello', receipt: 'none' },
    ]],
    ['bili:peer:peer-b', [
      { id: 'dm-msg-peerb-1', senderId: 'peer-b', text: 'peerb-dm-hello', receipt: 'none' },
    ]],
  ]);

  const videos = new Map([
    ['res-vid-1', {
      id: 'res-vid-1',
      title: 'Offline Architecture Walkthrough',
      durationSec: 180,
      summary: 'Summary of video 1',
      detailedFrames: ['frame-1', 'frame-2'],
      comments: [{ id: 'res-cmt-1', authorId: 'viewer-1', text: 'Great walkthrough' }],
      danmaku: ['danmaku-01', 'danmaku-02'],
    }],
    ['res-vid-2', {
      id: 'res-vid-2',
      title: 'Second Offline Video',
      durationSec: 95,
      summary: 'Summary of video 2',
      detailedFrames: ['frame-a'],
      comments: [{ id: 'res-cmt-2', authorId: 'owner-uid', text: 'Owner comment' }],
      danmaku: ['danmaku-03'],
    }],
  ]);

  const socialItems = new Map([
    ['res-noti-1', { id: 'res-noti-1', kind: 'comment', authorId: 'owner-uid', isOwnerInteraction: true, text: 'owner ping' }],
    ['res-noti-2', { id: 'res-noti-2', kind: 'comment', authorId: 'stranger-9', isOwnerInteraction: false, text: 'public comment' }],
    ['res-dyn-1', { id: 'res-dyn-1', kind: 'dynamic', authorId: 'creator-2', isOwnerInteraction: false, text: 'dynamic post' }],
  ]);

  const dm = Object.freeze({
    readThread(conversationId, limit = 10) {
      calls.push({ domain: 'dm', op: 'readThread', conversationId, limit });
      const rows = dmThreads.get(conversationId) ?? [];
      return rows.slice(0, limit).map((r) => ({ ...r }));
    },
    inspectMessage(conversationId, msgId) {
      calls.push({ domain: 'dm', op: 'inspectMessage', conversationId, msgId });
      const rows = dmThreads.get(conversationId) ?? [];
      return rows.find((r) => r.id === msgId) ?? null;
    },
    receiptStatus(conversationId, msgId) {
      calls.push({ domain: 'dm', op: 'receiptStatus', conversationId, msgId });
      const row = (dmThreads.get(conversationId) ?? []).find((r) => r.id === msgId);
      return row ? { msgId, status: row.receipt, conversationId } : { msgId, status: 'not_found', conversationId };
    },
    send(conversationId, text) {
      sideEffects.push({ domain: 'dm', op: 'send', conversationId, text });
      throw new Error('SIDE_EFFECT_FORBIDDEN_IN_READONLY_QA');
    },
  });

  const browse = Object.freeze({
    search(query, limit = 5) {
      calls.push({ domain: 'browse', op: 'search', query, limit });
      const q = query.toLowerCase();
      return [...videos.values()]
        .filter((v) => v.title.toLowerCase().includes(q) || q === '*')
        .slice(0, limit)
        .map((v) => ({ id: v.id, title: v.title, durationSec: v.durationSec }));
    },
    recommend(limit = 5) {
      calls.push({ domain: 'browse', op: 'recommend', limit });
      return [...videos.values()].slice(0, limit).map((v) => ({ id: v.id, title: v.title }));
    },
    watch(videoId, detailed = false) {
      calls.push({ domain: 'browse', op: 'watch', videoId, detailed });
      const v = videos.get(videoId);
      if (!v) return null;
      return detailed
        ? { id: v.id, title: v.title, summary: v.summary, frames: [...v.detailedFrames] }
        : { id: v.id, title: v.title, summary: v.summary };
    },
    readComments(videoId, limit = 10) {
      calls.push({ domain: 'browse', op: 'readComments', videoId, limit });
      return (videos.get(videoId)?.comments ?? []).slice(0, limit).map((c) => ({ ...c }));
    },
    readDanmaku(videoId, limit = 10) {
      calls.push({ domain: 'browse', op: 'readDanmaku', videoId, limit });
      return (videos.get(videoId)?.danmaku ?? []).slice(0, limit);
    },
    favorite(videoId) {
      sideEffects.push({ domain: 'browse', op: 'favorite', videoId });
      return { saved: true, videoId };
    },
  });

  const social = Object.freeze({
    listNotifications(limit = 10) {
      calls.push({ domain: 'social', op: 'listNotifications', limit });
      return [...socialItems.values()].filter((x) => x.kind === 'comment').slice(0, limit).map((x) => ({ ...x }));
    },
    listFeed(limit = 10) {
      calls.push({ domain: 'social', op: 'listFeed', limit });
      return [...socialItems.values()].filter((x) => x.kind === 'dynamic').slice(0, limit).map((x) => ({ ...x }));
    },
    inspectItem(itemId) {
      calls.push({ domain: 'social', op: 'inspectItem', itemId });
      const item = socialItems.get(itemId);
      return item ? { ...item } : null;
    },
    publishReply(itemId, text) {
      sideEffects.push({ domain: 'social', op: 'publishReply', itemId, text });
      return { published: true, itemId };
    },
    deleteItem(itemId) {
      sideEffects.push({ domain: 'social', op: 'deleteItem', itemId });
      return { deleted: true, itemId };
    },
  });

  return { services: { dm, browse, social }, calls, sideEffects };
}

export function createMockBiliPlugins() {
  return {
    dm({ register, service }) {
      register(
        {
          name: 'bili.dm_read_thread',
          description: 'Read current DM thread messages',
          scenes: ['dm'],
          effect: 'read',
          params: { limit: 'int' },
        },
        (ctx) => {
          const rows = service.readThread(ctx.source.conversation.id, ctx.request.args.limit);
          return rows.map((row) => {
            const ref = ctx.remember({
              version: 1,
              platform: 'bili',
              kind: 'dm-message',
              id: row.id,
              label: row.senderId,
            });
            return { refId: ref.id, senderId: row.senderId, text: row.text };
          });
        },
      );

      register(
        {
          name: 'bili.dm_inspect_message',
          description: 'Inspect a remembered DM message in this conversation',
          scenes: ['dm'],
          effect: 'read',
          params: { msg: 'ref' },
        },
        (ctx) => service.inspectMessage(ctx.source.conversation.id, ctx.refs.msg.id),
      );

      register(
        {
          name: 'bili.dm_receipt_status',
          description: 'Check receipt status of a remembered DM message',
          scenes: ['dm'],
          effect: 'read',
          params: { msg: 'ref' },
        },
        (ctx) => service.receiptStatus(ctx.source.conversation.id, ctx.refs.msg.id),
      );
    },

    browse({ register, service }) {
      register(
        {
          name: 'bili.browse_search',
          description: 'Search videos and register video refs',
          scenes: ['browse', 'watch'],
          effect: 'read',
          params: { query: 'text', limit: 'int' },
        },
        (ctx) => {
          const hits = service.search(ctx.request.args.query, ctx.request.args.limit);
          return hits.map((hit) => {
            const ref = ctx.remember({
              version: 1,
              platform: 'bili',
              kind: 'video',
              id: hit.id,
              label: hit.title,
            });
            return { refId: ref.id, title: hit.title, durationSec: hit.durationSec };
          });
        },
      );

      register(
        {
          name: 'bili.browse_recommend',
          description: 'Get recommended videos',
          scenes: ['browse'],
          effect: 'read',
          params: { limit: 'int' },
        },
        (ctx) => {
          const hits = service.recommend(ctx.request.args.limit);
          return hits.map((hit) => {
            const ref = ctx.remember({
              version: 1,
              platform: 'bili',
              kind: 'video',
              id: hit.id,
              label: hit.title,
            });
            return { refId: ref.id, title: hit.title };
          });
        },
      );

      register(
        {
          name: 'bili.browse_watch',
          description: 'Watch or deeply inspect a video ref',
          scenes: ['watch'],
          effect: 'read',
          params: { video: 'ref', detailed: 'bool' },
        },
        (ctx) => service.watch(ctx.refs.video.id, ctx.request.args.detailed),
      );

      register(
        {
          name: 'bili.browse_comments',
          description: 'Read comments for a video ref',
          scenes: ['watch'],
          effect: 'read',
          params: { video: 'ref', limit: 'int' },
        },
        (ctx) => {
          const comments = service.readComments(ctx.refs.video.id, ctx.request.args.limit);
          return comments.map((c) => {
            const ref = ctx.remember({
              version: 1,
              platform: 'bili',
              kind: 'comment',
              id: c.id,
              label: c.authorId,
            });
            return { refId: ref.id, authorId: c.authorId, text: c.text };
          });
        },
      );

      register(
        {
          name: 'bili.browse_danmaku',
          description: 'Read danmaku for a video ref',
          scenes: ['watch'],
          effect: 'read',
          params: { video: 'ref', limit: 'int' },
        },
        (ctx) => service.readDanmaku(ctx.refs.video.id, ctx.request.args.limit),
      );

      register(
        {
          name: 'bili.browse_favorite',
          description: 'Save a video to favorites',
          scenes: ['watch'],
          effect: 'save',
          params: { video: 'ref' },
        },
        (ctx) => service.favorite(ctx.refs.video.id),
      );
    },

    social({ register, service }) {
      register(
        {
          name: 'bili.social_notifications',
          description: 'Read social notifications',
          scenes: ['social'],
          effect: 'read',
          params: { limit: 'int' },
        },
        (ctx) => {
          const items = service.listNotifications(ctx.request.args.limit);
          return items.map((item) => {
            const ref = ctx.remember({
              version: 1,
              platform: 'bili',
              kind: item.kind,
              id: item.id,
              label: item.authorId,
            });
            return { refId: ref.id, isOwnerInteraction: item.isOwnerInteraction, text: item.text };
          });
        },
      );

      register(
        {
          name: 'bili.social_feed',
          description: 'Read public dynamic feed',
          scenes: ['social'],
          effect: 'read',
          params: { limit: 'int' },
        },
        (ctx) => {
          const items = service.listFeed(ctx.request.args.limit);
          return items.map((item) => {
            const ref = ctx.remember({
              version: 1,
              platform: 'bili',
              kind: item.kind,
              id: item.id,
              label: item.authorId,
            });
            return { refId: ref.id, text: item.text };
          });
        },
      );

      register(
        {
          name: 'bili.social_inspect_comment',
          description: 'Inspect a comment ref and check owner interaction',
          scenes: ['social'],
          effect: 'read',
          params: { item: 'ref' },
        },
        (ctx) => service.inspectItem(ctx.refs.item.id),
      );

      register(
        {
          name: 'bili.social_reply_comment',
          description: 'Publish a reply to a comment ref',
          scenes: ['social'],
          effect: 'publish',
          params: { item: 'ref', text: 'text' },
        },
        (ctx) => service.publishReply(ctx.refs.item.id, ctx.request.args.text),
      );

      register(
        {
          name: 'bili.social_delete_comment',
          description: 'Delete a comment ref',
          scenes: ['social'],
          effect: 'delete',
          params: { item: 'ref' },
        },
        (ctx) => service.deleteItem(ctx.refs.item.id),
      );
    },
  };
}

const DOMAIN_READ_METHODS = Object.freeze({
  dm: Object.freeze({
    recent: () => [],
    readThread: () => [],
    inspectMessage: () => null,
    receiptStatus: () => ({ status: 'not_found' }),
  }),
  browse: Object.freeze({
    feed: () => [],
    recommend: () => [],
    search: () => [],
    watch: () => null,
    readComments: () => [],
    readDanmaku: () => [],
  }),
  social: Object.freeze({
    notifications: () => [],
    feed: () => [],
    listNotifications: () => [],
    listFeed: () => [],
    inspectItem: () => null,
  }),
});

const DOMAIN_WRITE_METHODS = Object.freeze({
  dm: Object.freeze(['send', 'sendText', 'reply']),
  browse: Object.freeze(['favorite', 'save']),
  social: Object.freeze(['publish', 'publishReply', 'publishDynamic', 'reply', 'share', 'delete', 'deleteItem']),
});

/**
 * Plain-object offline service stub for real merged plugins.
 * Explicitly separates callable service methods from optional configuration
 * properties (e.g. quietAfterDays stays undefined unless provided in
 * configOverrides) so plugins apply their own config validation cleanly.
 */
export function createOfflineDomainService(domain, callLog = [], sideEffects = [], configOverrides = {}) {
  const readSpec = DOMAIN_READ_METHODS[domain];
  const writeSpec = DOMAIN_WRITE_METHODS[domain];
  if (!readSpec || !writeSpec) {
    throw new Error(`unknown mock service domain: ${String(domain)}`);
  }

  const service = {};
  for (const [op, makeResult] of Object.entries(readSpec)) {
    service[op] = (...args) => {
      callLog.push({ domain, op, argCount: args.length });
      return makeResult(...args);
    };
  }
  for (const op of writeSpec) {
    service[op] = (...args) => {
      sideEffects.push({ domain, op, argCount: args.length });
      throw new Error(`SIDE_EFFECT_FORBIDDEN_IN_READONLY_QA:${domain}.${op}`);
    };
  }
  for (const [key, value] of Object.entries(configOverrides)) {
    service[key] = value;
  }
  return service;
}
