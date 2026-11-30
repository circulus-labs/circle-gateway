export { fromBase64Url, toBase64Url } from './encoding.js'
export { fingerprint, generateIdentity, identityFromSecret, type KeyPair } from './identity.js'
export {
  AGENT_ID,
  PAIRING_SECRET_BYTES,
  PairingCodeError,
  decodePairingCode,
  encodePairingCode,
  newPairingSecret,
  pairingSecretMatches,
  type PairingCode,
} from './pairing.js'
export {
  DEFAULT_MAX_MESSAGE,
  SecureChannel,
  acceptDeviceHandshake,
  prologue,
  startDeviceHandshake,
  type AgentWelcome,
  type DeviceHello,
} from './channel.js'
export { CipherState, IKInitiator, IKResponder, MAX_MESSAGE, MAX_PLAINTEXT, NoiseError, PROTOCOL_NAME, type Established } from './noise.js'
export {
  CONN_BYTES,
  RELAY_AUTH_PREFIX,
  RELAY_MAX_FRAME,
  RELAY_SUBPROTOCOL,
  RelayClose,
  isRelayToken,
  packAgentFrame,
  unpackAgentFrame,
  type AgentState,
  type AgentToRelay,
  type RelayToAgent,
  type RelayToDevice,
} from './relay.js'
export { TunnelError, bodyText, decodeTunnel, encodeTunnel, type AgentTunnelHeader, type DeviceTunnelHeader, type TunnelHeader, type TunnelMessage } from './tunnel.js'
export { E2EClient, E2EError, TunnelSocket, type ConnectOptions, type DeviceState, type TunnelResponse, type WebSocketConstructor, type WebSocketLike } from './device.js'
