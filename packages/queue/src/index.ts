export { connectRedis } from "./connect.js";
import { hostname } from "node:os";

export {
  NOTIFICATIONS,
  PROBE_JOBS,
  STREAM_MAX_LENGTH,
  StreamConsumer,
  StreamProducer,
  deadLetterCommand,
  xaddCommand,
  type DeadLetter,
  type Delivery,
  type StreamConsumerOptions,
  type StreamNames,
} from "./stream.js";
export {
  startConsumerLoop,
  type ConsumerLoop,
  type ConsumerLoopEvents,
  type ConsumerLoopOptions,
  type HandlerResult,
  type MessageHandler,
} from "./consumer-loop.js";
export {
  channelTestSchema,
  isChannelTest,
  notifierMessageSchema,
  notificationEventSchema,
  probeJobMonitorSchema,
  probeJobSchema,
  runIdFor,
  toNotificationEvent,
  type ChannelTestRequest,
  type NotificationEvent,
  type NotifierMessage,
  type OutboxEvent,
  type ProbeJob,
  type ProbeJobMonitor,
} from "./jobs.js";
export { ReplyShapeError, type PendingEntry, type StreamEntry } from "./replies.js";

/** §3.7: `${hostname}-${pid}` — stable per process, distinct per instance. */
export function defaultConsumerId(): string {
  return `${hostname()}-${process.pid}`;
}
