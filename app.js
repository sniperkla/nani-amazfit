import { BaseApp } from '@zeppos/zml/base-app'

App(
  BaseApp({
    globalData: {
      selectedDestination: null,
      travelMode: 'moto',
      voiceLang: 'th',
      lastFix: null
    },
    onCreate() {},
    onDestroy() {}
  })
)
