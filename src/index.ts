import { createClient } from "@supabase/supabase-js";

export interface Env {
  BUCKET: R2Bucket;
  R2_PUBLIC_URL: string;
  IMAGE_QUEUE: Queue<QueueMessage>;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
}

interface QueueMessage {
  itemId: string;
  orderBy: string;
  sourceImageUrl: string;
}

interface RequestParams {
  itemId: string;
  orderBy: string;
  sourceImageUrl: string | null;
}

interface BulkItemInput {
  "item-id"?: string | number;
  item_id?: string | number;
  "order-by"?: string | number;
  order_by?: string | number;
  "source-image-url"?: string;
  source_image_url?: string;
}

type BulkItemResult =
  | {
      item_id: string;
      order_by: string;
      status: "queued";
    }
  | {
      item_id: string;
      order_by: string;
      status: "cached";
      url: string;
      key: string;
      content_type: string;
      size: number;
    }
  | {
      item_id: string;
      order_by: string;
      status: "no_image";
    }
  | {
      item_id: string;
      order_by: string;
      status: "invalid";
      error: string;
    }
  | {
      item_id: string;
      order_by: string;
      status: "error";
      error: string;
    };

const MAX_BULK_ITEMS = 500;
const QUEUE_BATCH_SIZE = 100;
const NO_IMAGE_LOCAL_URL = "No Image";

class NoImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoImageError";
  }
}

const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
  "image/x-icon": ".ico",
};

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function extensionFromContentType(contentType: string | null): string | null {
  if (!contentType) return null;
  const normalized = contentType.split(";")[0].trim().toLowerCase();
  return EXTENSION_BY_CONTENT_TYPE[normalized] ?? null;
}

function extensionFromUrl(imageUrl: string): string {
  try {
    const pathname = new URL(imageUrl).pathname;
    const match = pathname.match(/\.([a-zA-Z0-9]+)$/);
    if (!match) return "";
    return `.${match[1].toLowerCase()}`;
  } catch {
    return "";
  }
}

function publicObjectUrl(baseUrl: string, key: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const encodedKey = key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${normalizedBase}/${encodedKey}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isValidKeySegment(value: string): boolean {
  return value.length > 0 && !value.includes("/");
}

function buildItemKeyPrefix(itemId: string, orderBy: string): string {
  return `item-images/${itemId}-${orderBy}`;
}

function objectToResponse(env: Env, object: R2Object) {
  return {
    url: publicObjectUrl(env.R2_PUBLIC_URL, object.key),
    key: object.key,
    content_type:
      object.httpMetadata?.contentType ?? "application/octet-stream",
    size: object.size,
  };
}

async function findExistingItemImage(
  bucket: R2Bucket,
  itemId: string,
  orderBy: string,
): Promise<R2Object | null> {
  const prefix = buildItemKeyPrefix(itemId, orderBy);
  const keyPattern = new RegExp(
    `^${escapeRegex(prefix)}(\\.[a-zA-Z0-9]+)?$`,
  );
  const listed = await bucket.list({ prefix });
  const match = listed.objects.find((object) => keyPattern.test(object.key));
  if (!match) return null;
  return bucket.head(match.key);
}

async function parseRequestParams(
  request: Request,
): Promise<RequestParams | null> {
  const { searchParams } = new URL(request.url);
  const queryItemId = searchParams.get("item-id");
  const queryOrderBy = searchParams.get("order-by");
  const querySourceImageUrl = searchParams.get("source-image-url");

  if (queryItemId !== null || queryOrderBy !== null) {
    return {
      itemId: queryItemId ?? "",
      orderBy: queryOrderBy ?? "",
      sourceImageUrl: querySourceImageUrl,
    };
  }

  if (request.method !== "POST") return null;

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return null;

  const body = (await request.json()) as {
    "item-id"?: string | number;
    "order-by"?: string | number;
    "source-image-url"?: string;
  };

  return {
    itemId: normalizeStringField(body["item-id"]),
    orderBy: normalizeStringField(body["order-by"]),
    sourceImageUrl: body["source-image-url"] ?? null,
  };
}

function parseSourceUrl(sourceImageUrl: string): URL | null {
  try {
    const sourceUrl = new URL(sourceImageUrl);
    if (!["http:", "https:"].includes(sourceUrl.protocol)) {
      return null;
    }
    return sourceUrl;
  } catch {
    return null;
  }
}

function normalizeStringField(value: string | number | undefined | null): string {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function normalizeBulkItem(item: BulkItemInput): {
  itemId: string;
  orderBy: string;
  sourceImageUrl: string | null;
} {
  const sourceImageUrl =
    item["source-image-url"] ?? item.source_image_url ?? "";

  return {
    itemId: normalizeStringField(item["item-id"] ?? item.item_id),
    orderBy: normalizeStringField(item["order-by"] ?? item.order_by),
    sourceImageUrl: normalizeStringField(sourceImageUrl) || null,
  };
}

function validateBulkItemIdentity(
  itemId: string,
  orderBy: string,
): BulkItemResult | null {
  if (!itemId) {
    return {
      item_id: itemId,
      order_by: orderBy,
      status: "invalid",
      error: "Missing required parameter: item-id",
    };
  }
  if (!orderBy) {
    return {
      item_id: itemId,
      order_by: orderBy,
      status: "invalid",
      error: "Missing required parameter: order-by",
    };
  }
  if (!isValidKeySegment(itemId) || !isValidKeySegment(orderBy)) {
    return {
      item_id: itemId,
      order_by: orderBy,
      status: "invalid",
      error: "item-id and order-by must not be empty or contain '/'",
    };
  }

  return null;
}

function createSupabaseClient(env: Env) {
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

async function sendQueueMessagesInBatches(
  queue: Queue<QueueMessage>,
  messages: QueueMessage[],
): Promise<void> {
  for (let i = 0; i < messages.length; i += QUEUE_BATCH_SIZE) {
    const chunk = messages.slice(i, i + QUEUE_BATCH_SIZE);
    await queue.sendBatch(
      chunk.map((message) => ({
        body: message,
      })),
    );
  }
}

async function handleBulkEnqueue(
  request: Request,
  env: Env,
): Promise<Response> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return jsonResponse({ error: "Content-Type must be application/json" }, 400);
  }

  let body: { images?: BulkItemInput[] };
  try {
    body = (await request.json()) as { images?: BulkItemInput[] };
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!Array.isArray(body.images)) {
    return jsonResponse({ error: "Missing required field: images" }, 400);
  }
  if (body.images.length === 0) {
    return jsonResponse({ error: "images must not be empty" }, 400);
  }
  if (body.images.length > MAX_BULK_ITEMS) {
    return jsonResponse(
      { error: `images exceeds maximum of ${MAX_BULK_ITEMS}` },
      400,
    );
  }

  if (!env.R2_PUBLIC_URL) {
    return jsonResponse({ error: "R2_PUBLIC_URL is not configured" }, 500);
  }

  const results: BulkItemResult[] = [];
  const toQueue: QueueMessage[] = [];
  const normalizedItems = body.images.map(normalizeBulkItem);

  for (const item of normalizedItems) {
    const { itemId, orderBy, sourceImageUrl } = item;
    const invalid = validateBulkItemIdentity(itemId, orderBy);
    if (invalid) {
      results.push(invalid);
      continue;
    }

    try {
      if (!sourceImageUrl) {
        await updateItemImageLocalUrl(
          env,
          itemId,
          orderBy,
          NO_IMAGE_LOCAL_URL,
        );
        results.push({
          item_id: itemId,
          order_by: orderBy,
          status: "no_image",
        });
        continue;
      }

      if (!parseSourceUrl(sourceImageUrl)) {
        await updateItemImageLocalUrl(
          env,
          itemId,
          orderBy,
          NO_IMAGE_LOCAL_URL,
        );
        results.push({
          item_id: itemId,
          order_by: orderBy,
          status: "no_image",
        });
        continue;
      }

      const existing = await findExistingItemImage(env.BUCKET, itemId, orderBy);
      if (existing) {
        await updateItemImageLocalUrl(
          env,
          itemId,
          orderBy,
          publicObjectUrl(env.R2_PUBLIC_URL, existing.key),
        );
        results.push({
          item_id: itemId,
          order_by: orderBy,
          status: "cached",
          ...objectToResponse(env, existing),
        });
        continue;
      }

      toQueue.push({ itemId, orderBy, sourceImageUrl });
      results.push({
        item_id: itemId,
        order_by: orderBy,
        status: "queued",
      });
    } catch (error) {
      results.push({
        item_id: itemId,
        order_by: orderBy,
        status: "error",
        error: errorMessage(error),
      });
    }
  }

  if (toQueue.length > 0) {
    await sendQueueMessagesInBatches(env.IMAGE_QUEUE, toQueue);
  }

  const queued = results.filter((result) => result.status === "queued").length;
  const cached = results.filter((result) => result.status === "cached").length;
  const noImage = results.filter((result) => result.status === "no_image").length;
  const invalid = results.filter((result) => result.status === "invalid").length;
  const errors = results.filter((result) => result.status === "error").length;

  return jsonResponse(
    {
      status: "queued",
      total: results.length,
      queued,
      cached,
      no_image: noImage,
      invalid,
      errors,
      results,
    },
    202,
  );
}

async function saveItemImageFromUrl(
  env: Env,
  itemId: string,
  orderBy: string,
  sourceImageUrl: string,
): Promise<R2Object> {
  const existing = await findExistingItemImage(env.BUCKET, itemId, orderBy);
  if (existing) return existing;

  const sourceUrl = parseSourceUrl(sourceImageUrl);
  if (!sourceUrl) {
    throw new Error("Invalid source-image-url");
  }

  let imageResponse: Response;
  try {
    imageResponse = await fetch(sourceUrl.toString(), {
      redirect: "follow",
      headers: {
        Accept: "image/*",
      },
    });
  } catch {
    throw new Error("Failed to fetch image from URL");
  }

  if (!imageResponse.ok) {
    if ([400, 404, 410].includes(imageResponse.status)) {
      throw new NoImageError(
        `Upstream image not found (${imageResponse.status})`,
      );
    }
    throw new Error(
      `Upstream image request failed with status ${imageResponse.status}`,
    );
  }

  const contentType =
    imageResponse.headers.get("content-type") ?? "application/octet-stream";
  const normalizedContentType = contentType.split(";")[0].trim().toLowerCase();
  if (
    !normalizedContentType.startsWith("image/") &&
    normalizedContentType !== "application/octet-stream"
  ) {
    throw new NoImageError(
      `Upstream response is not an image (${normalizedContentType})`,
    );
  }

  const extension =
    extensionFromContentType(contentType) ??
    extensionFromUrl(sourceImageUrl) ??
    "";
  const key = `${buildItemKeyPrefix(itemId, orderBy)}${extension}`;
  const imageData = await imageResponse.arrayBuffer();

  if (imageData.byteLength === 0) {
    throw new NoImageError("Upstream image is empty");
  }

  return env.BUCKET.put(key, imageData, {
    httpMetadata: {
      contentType,
    },
  });
}

function hasSupabaseConfig(env: Env): boolean {
  return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
}

async function updateItemImageLocalUrl(
  env: Env,
  itemId: string,
  orderBy: string,
  localUrl: string,
): Promise<void> {
  if (!hasSupabaseConfig(env)) {
    throw new Error(
      "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured",
    );
  }

  const supabase = createSupabaseClient(env);
  const { data, error } = await supabase
    .from("itemimages")
    .update({ local_image_url: localUrl })
    .eq("itemid", Number(itemId))
    .eq("orderby", Number(orderBy))
    .select("itemid");

  if (error) {
    throw new Error(`itemimages local_image_url update: ${error.message}`);
  }
  if (!data?.length) {
    throw new Error(
      `itemimages row not found for itemid=${itemId}, orderby=${orderBy}`,
    );
  }
}

async function processItemImageMessage(
  env: Env,
  message: QueueMessage,
): Promise<void> {
  const object = await saveItemImageFromUrl(
    env,
    message.itemId,
    message.orderBy,
    message.sourceImageUrl,
  );

  await updateItemImageLocalUrl(
    env,
    message.itemId,
    message.orderBy,
    publicObjectUrl(env.R2_PUBLIC_URL, object.key),
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleFetch(request, env);
    } catch (error) {
      return jsonResponse({ error: errorMessage(error) }, 500);
    }
  },

  async queue(
    batch: MessageBatch<QueueMessage>,
    env: Env,
  ): Promise<void> {
    for (const message of batch.messages) {
      try {
        await processItemImageMessage(env, message.body);
        message.ack();
      } catch (error) {
        if (error instanceof NoImageError) {
          try {
            await updateItemImageLocalUrl(
              env,
              message.body.itemId,
              message.body.orderBy,
              NO_IMAGE_LOCAL_URL,
            );
            message.ack();
          } catch {
            message.retry();
          }
          continue;
        }
        message.retry();
      }
    }
  },
};

async function handleFetch(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const { pathname } = new URL(request.url);
  if (request.method === "POST" && pathname === "/bulk") {
    return handleBulkEnqueue(request, env);
  }

  const params = await parseRequestParams(request);
  if (!params) {
    return jsonResponse(
      { error: "Missing required parameters: item-id, order-by" },
      400,
    );
  }

  const { itemId, orderBy, sourceImageUrl } = params;

  if (!itemId) {
    return jsonResponse({ error: "Missing required parameter: item-id" }, 400);
  }
  if (!orderBy) {
    return jsonResponse(
      { error: "Missing required parameter: order-by" },
      400,
    );
  }
  if (!isValidKeySegment(itemId) || !isValidKeySegment(orderBy)) {
    return jsonResponse(
      { error: "item-id and order-by must not be empty or contain '/'" },
      400,
    );
  }

  if (!env.R2_PUBLIC_URL) {
    return jsonResponse(
      { error: "R2_PUBLIC_URL is not configured" },
      500,
    );
  }

  const existing = await findExistingItemImage(env.BUCKET, itemId, orderBy);
  if (existing) {
    await updateItemImageLocalUrl(
      env,
      itemId,
      orderBy,
      publicObjectUrl(env.R2_PUBLIC_URL, existing.key),
    );
    return jsonResponse(objectToResponse(env, existing));
  }

  if (!sourceImageUrl) {
    await updateItemImageLocalUrl(
      env,
      itemId,
      orderBy,
      NO_IMAGE_LOCAL_URL,
    );
    return jsonResponse(
      { status: "no_image", item_id: itemId, order_by: orderBy },
      404,
    );
  }

  const sourceUrl = parseSourceUrl(sourceImageUrl);
  if (!sourceUrl) {
    await updateItemImageLocalUrl(
      env,
      itemId,
      orderBy,
      NO_IMAGE_LOCAL_URL,
    );
    return jsonResponse(
      { status: "no_image", item_id: itemId, order_by: orderBy },
      404,
    );
  }

  await env.IMAGE_QUEUE.send({ itemId, orderBy, sourceImageUrl });

  return jsonResponse(
    { status: "queued", item_id: itemId, order_by: orderBy },
    202,
  );
}
