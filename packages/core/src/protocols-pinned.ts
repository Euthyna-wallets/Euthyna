/**
 * Written by `scripts/verify-registry.ts --write`: what each registry contract ran when it was
 * entered. The weekly check fails when the chain no longer says the same; review, then rewrite.
 */
import type { RegistryContract } from "./protocols.js";

export const PINNED: Record<string, Omit<RegistryContract, "label" | "address" | "source" | "verified">> = {
  "eip155:1/0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45": {"codeHash":"0x6ec798e80f3a19de650826338677604e54d6664f44a33b53a20b22b1939f402e"},
  "eip155:1/0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": {"codeHash":"0x630181884786c962140041cffa3acffbf39d8c93bde1a62b7b55046e57400557"},
  "eip155:1/0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2": {"proxy":"eip1967","implementation":"0x4295Fe69b3e978Eb511e4558B4407AD871612fCb","codeHash":"0xe334f592d8ff872871487568216f48dfbe98822bbf8c9c2ec55242db3a07028e"},
  "eip155:1/0x90551c1795392094fe6d29b758eccd233cfaa260": {"codeHash":"0x22f5fcde01d5702c916f85fff3958152ecb7fd03612e5600b1e72d1536ec2097"},
  "eip155:1/0x9fb7b4477576fe5b32be4c1843afb1e55f251b33": {"codeHash":"0x131b2014b67d86e5a1fcd6be7b6817b76ae9ac1663266f88366e526666297828"},
  "eip155:1/0xa3931d71877c0e7a3148cb7eb4463524fec27fbd": {"proxy":"eip1967","implementation":"0x4e7991e5C547ce825BdEb665EE14a3274f9F61e0","codeHash":"0xc80a36f3ada09727300a955ca9bbef907b2bc4b3438fc90b826f03bf9be40baa"},
  "eip155:1/0xae7ab96520de3a18e5e111b5eaab095312d7fe84": {"proxy":"aragon","implementation":"0x028271E30a695c0527A0C50cA30603feD004cDb0","codeHash":"0xb74d1082863f9295e1691cb1c609062dbfd0e388ae52f0243017801b7556e488"},
  "eip155:1/0xbc65ad17c5c0a2a4d159fa5a503f4992c7b545fe": {"proxy":"eip1967","implementation":"0xf943Cb8D5f06f2bBF352878ebEF3Ec5C537A20bA","codeHash":"0xb31ac6c961f00a9cb52c78c822c823010c26b765394df91ed9e7419c7e161cfa"},
  "eip155:1/0xc3d688b66703497daa19211eedff47f25384cdc3": {"proxy":"eip1967","implementation":"0x0B07565A8ef48170e15918b251EbD95109B23255","codeHash":"0x82a5516ab5d27cb1ba58622c1f85398a7d5456429d99b8643919c4dd283dbbb4"},
  "eip155:42161/0x1a996cb54bb95462040408c06122d45d6cdb6096": {"codeHash":"0x9c80b29776890f7adf531de64df342cbb09c99ee5af4b583c0d1c70d2e86291b"},
  "eip155:42161/0x45df0656f8adf017590009d2f1898eeca4f0a205": {"codeHash":"0x451fc3c6fbf2e22a9c0d7ebc03d61d33d66cda45041a7e739798d2e539c03e80"},
  "eip155:42161/0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45": {"codeHash":"0x209f9820ed7257d51c2f96ee837e8ec057b44774899f4be16fc45bd30cbb16f6"},
  "eip155:42161/0x794a61358d6845594f94dc1db02a252b5b4814ad": {"proxy":"eip1967","implementation":"0xa6E7d235A5B2fc7811d10669bbe20fA14B658A1e","codeHash":"0x1f369913d01c3141dff9de25fe35d096c468b1d43d7996b3a1ba7fa0d759a0ec"},
  "eip155:42161/0x940098b108fb7d0a7e374f6eded7760787464609": {"proxy":"eip1967","implementation":"0xdC8DF20bE448E41FdE88E2478d6Bc4d3C9A092d6","codeHash":"0xfa0213340664ef4f9523d7a506665a1589af49728bbd70e7364753c52dc927a5"},
  "eip155:42161/0x9c4ec768c28520b50860ea7a15bd7213a9ff58bf": {"proxy":"eip1967","implementation":"0x9398741A8481787EE064293e2Da4aD795fA11b7a","codeHash":"0x4fb1fc456a93cbce6a75e39feb2a01297a06ab6e206114fb6a80c179637e99df"},
  "eip155:8453/0x2626664c2603336e57b271c5c0b26f421741e481": {"codeHash":"0x38bd640f47df62b2fd5a6755a63f4976ad847dc9b946ae0d145d21d16bb124e4"},
  "eip155:8453/0x3128a0f7f0ea68e7b7c9b00afa7e41045828e858": {"proxy":"eip1967","implementation":"0x6ACC02ddd82206a44ff4EC13977E63d1a29C7723","codeHash":"0x4eceef567fcf80323295bd4c25dae8495bd7d4f2ddeebd0d84cd771b3e1cf10d"},
  "eip155:8453/0x9272d6153133175175bc276512b2336be3931ce9": {"codeHash":"0xc72eb7d214a85268c64e5d01f31f97abd8de48b8f23d8d8f32fa951f9c6c146a"},
  "eip155:8453/0xa238dd80c259a72e81d7e4664a9801593f98d1c5": {"proxy":"eip1967","implementation":"0xf248Dd0AdB01e78043e8a423b8504c8129F11918","codeHash":"0xa4d2855cd851dc69a5bef2dfc99504ab6b101f29c5353a4b043eece444780771"},
  "eip155:8453/0xb125e6687d4313864e53df431d5425969c15eb2f": {"proxy":"eip1967","implementation":"0xB6ef22A5d7C3214C767b39213556e11E46fF8f3e","codeHash":"0x7b0c8cbc467a3645cd6acd2906ad3da1e89358e2194c4a8a48b7381629b561d3"},
  "eip155:8453/0xf42f5795d9ac7e9d757db633d693cd548cfd9169": {"codeHash":"0x7bb1bad9cc6f098488c71a052e917f646cb335cf64c64d244e6d14ee57b7c743"},
  "eip155:999/0x393d0b87ed38fc779fd9611144ae649ba6082109": {"proxy":"eip1967","implementation":"0x23fDA3B9f944DbEAf2DCD5e7b9f8207b102c933f","codeHash":"0x953b636e19994971ca55a45b10538a89c11c7f96d5c68b87762dd8aa1ed7dfd2"},
  "near:mainnet/linear-protocol.near": {"codeHash":"5LiDVDd1gh7ofVNbiA9VXrWwkv2m8tw46jZqYeuoC3SG"},
  "near:mainnet/lst.rhealab.near": {"codeHash":"EPLT4C61pkVYf5Km6dC4X9x5PMo6rfBwuEwo7vgKpmuv"},
  "near:mainnet/meta-pool.near": {"codeHash":"J6pS9R23vzbwxGB8eMq4qrn8UhciEYHsVbR9UJPyLNxh"},
  "solana:mainnet/spoo1ku8wfxondmhpsrgstsg1y47rzgn41slunakuhy": {"deploySlot":469669929},
};
