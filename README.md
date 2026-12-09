# flow-frontend

모노레포의 공유 패키지(`api-client`, `repository-store`)를 CI 로 publish 하고, 소비처 레포가 트레인 기간에 dist-tag 로 받는 흐름을 처음부터 끝까지 돌려 본 테스트 레포다.

| 레포 | 역할 | 도구 |
| --- | --- | --- |
| [flow-frontend](https://github.com/mskwon1/flow-frontend) | 패키지를 만드는 모노레포 | pnpm 10 |
| [flow-consumer-admin](https://github.com/mskwon1/flow-consumer-admin) | 소비처. PR A 를 받는다(`bus`) | pnpm 8, Node 16 |
| [flow-consumer-form](https://github.com/mskwon1/flow-consumer-form) | 소비처. PR B 를 받는다(`bus`) | pnpm 10 |
| [flow-consumer-messenger](https://github.com/mskwon1/flow-consumer-messenger) | 소비처. PR C 를 받는다(`taxi`) | pnpm 10 |

## 버전

| 언제 | 버전 | dist-tag | workflow |
| --- | --- | --- | --- |
| PR 에 `/publish-snapshot` 코멘트 | `0.0.0-pr<N>-<sha7>` | `pr-<N>` | `snapshot.yml` |
| 트레인 브랜치(`bus/2026.12.09` 등)에 머지 | `0.0.0-<트레인>-<yyyymmdd>-<sha7>` | `bus-20261209` 등 | `train.yml` |
| `main` 에 머지 | patch +1 | `latest`, 대응 트레인에 `<트레인>-release` | `release.yml` |

PR·트레인·정식 모두 바뀐 경로의 패키지만 낸다. 트레인·정식 publish 뒤와 매시간 `bump.yml`(bump bot)이 소비처 트레인 브랜치의 트레인 prerelease 줄을 정확한 최신 prerelease 나 정식 번호로 바꾸는 PR 을 열고 자동 머지를 켠다.

`seed-history.yml` 은 시나리오 출발 상태(소비처가 쓰는 옛 정식 버전)를 만들려고 한 번 돌린 것이다.
