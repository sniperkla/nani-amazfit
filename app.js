import { BaseApp } from '@zeppos/zml/base-app'

App(
  BaseApp({
    globalData: {
      selectedDestination: null,
      travelMode: 'driving',
      lastFix: null
    },
    onCreate() {},
    onDestroy() {}
  })
)
