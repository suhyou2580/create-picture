/**
 * 兼容壳：`qq-send.js` 是 v0.1 的路径，现在实体在 `deliver/qq-onebot.js`。
 *
 * 注意签名变了：delivery 层的第一个参数是**该 delivery 自己的配置块**
 * （`cfg.deliveries['qq-onebot']`），不是全局 cfg。旧代码 `sendImage(cfg, {...})`
 * 请改用 `deliverImage(cfg, {...})`（见 src/deliver/index.js）。
 */
export {
  sendImage,
  probe,
  probe as probeGateway,
  parseSessionKey,
  assertAllowed,
  resolveTransport,
} from './deliver/qq-onebot.js';
