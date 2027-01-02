function cleanValue(raw) {
  if (raw == null) return ''
  let s = String(raw).trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const parsed = JSON.parse(s)
      if (typeof parsed === 'string') s = parsed.trim()
    } catch (_) {
      s = s.slice(1, -1).trim()
    }
  }
  return s
}

function getOfflineRouteSummary(props) {
  try {
    const raw = props.settingsStorage.getItem('last_offline_route')
    if (!raw) return null
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!parsed || !Array.isArray(parsed.points) || parsed.points.length < 2) return null
    const ageMin =
      typeof parsed.ts === 'number'
        ? Math.max(0, Math.round((Date.now() - parsed.ts) / 60000))
        : null
    return {
      name: parsed.to_name || 'Cached destination',
      pointsCount: parsed.points.length,
      stepsCount: Array.isArray(parsed.steps) ? parsed.steps.length : 0,
      ageMin
    }
  } catch (_) {
    return null
  }
}

const CARD_STYLE = {
  backgroundColor: '#0a1324',
  borderRadius: '16px',
  padding: '16px',
  marginBottom: '12px',
  border: '1px solid #1f3554'
}

const SECTION_TITLE_STYLE = {
  fontWeight: '700',
  fontSize: '11px',
  color: '#64748b',
  letterSpacing: '1.1px',
  marginBottom: '12px'
}

const INPUT_LABEL_STYLE = {
  fontSize: '12px',
  fontWeight: '600',
  color: '#94a3b8',
  marginBottom: '6px'
}

const INPUT_SUB_STYLE = {
  color: '#f8fafc',
  fontSize: '14px',
  border: '1px solid #263f63',
  backgroundColor: '#040812',
  borderRadius: '10px',
  padding: '11px 12px'
}

function pillButtonStyle(active, activeBg, activeBorder) {
  return {
    flex: 1,
    backgroundColor: active ? activeBg || '#0284c7' : '#101e36',
    color: active ? '#ffffff' : '#94a3b8',
    border: `1px solid ${active ? activeBorder || '#38bdf8' : '#1f3554'}`,
    borderRadius: '10px',
    padding: '11px 8px',
    fontSize: '13px',
    fontWeight: active ? '700' : '500'
  }
}

function statChip(label, value, accent) {
  return View(
    {
      style: {
        flex: 1,
        backgroundColor: '#040812',
        borderRadius: '12px',
        padding: '10px 10px',
        border: '1px solid #16263d'
      }
    },
    [
      Text(
        {
          style: {
            fontSize: '10px',
            fontWeight: '600',
            color: '#64748b',
            letterSpacing: '0.8px',
            marginBottom: '3px'
          }
        },
        label
      ),
      Text(
        {
          style: {
            fontSize: '14px',
            fontWeight: '700',
            color: accent || '#f8fafc'
          }
        },
        value
      )
    ]
  )
}

AppSettingsPage({
  state: {
    props: {},
    manualName: '',
    manualCoords: '',
    statusMsg: ''
  },

  getDestinations(props) {
    try {
      const raw = props.settingsStorage.getItem('destinations')
      if (!raw) return []
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch (_) {
      return []
    }
  },

  saveDestinations(props, list) {
    props.settingsStorage.setItem('destinations', JSON.stringify(list.slice(0, 25)))
  },

  addManualDestination(props) {
    const coordsText = cleanValue(this.state.manualCoords)
    const m = coordsText.match(/(-?\d{1,2}\.\d+)\s*[,\s]\s*(-?\d{1,3}\.\d+)/)
    if (!m) {
      this.state.statusMsg = 'Enter valid lat, lng (e.g. 7.9519, 98.3381)'
      return
    }
    const lat = parseFloat(m[1])
    const lng = parseFloat(m[2])
    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      this.state.statusMsg = 'Coordinates out of range (-90..90, -180..180)'
      return
    }
    const name = cleanValue(this.state.manualName) || `${lat.toFixed(4)}, ${lng.toFixed(4)}`
    const list = this.getDestinations(props)
    list.unshift({
      id: `manual_${Date.now()}`,
      name: name.slice(0, 36),
      lat,
      lng,
      source: 'APP',
      favorite: false,
      created_at: Date.now()
    })
    this.saveDestinations(props, list)
    this.state.manualName = ''
    this.state.manualCoords = ''
    this.state.statusMsg = `Added "${name}" to watch cache`
  },

  build(props) {
    this.state.props = props
    const destinations = this.getDestinations(props)
    const serverUrl = cleanValue(props.settingsStorage.getItem('rust_server_url'))
    const hasKey = Boolean(cleanValue(props.settingsStorage.getItem('rust_api_key')))
    const mode = cleanValue(props.settingsStorage.getItem('travel_mode')) || 'moto'
    const voiceLang = cleanValue(props.settingsStorage.getItem('voice_lang')) || 'th'
    const offlineRoute = getOfflineRouteSummary(props)
    const isConfigured = Boolean(serverUrl && hasKey)
    const modeLabel = mode === 'driving' ? 'DRIVE' : mode === 'foot' ? 'WALK' : 'MOTO'
    const voiceLabel = voiceLang === 'en' ? 'EN' : voiceLang === 'off' ? 'OFF' : 'TH'

    return View(
      {
        style: {
          padding: '16px',
          backgroundColor: '#040812',
          minHeight: '100%'
        }
      },
      [
        // Obsidian Precision Cockpit Hero
        View(
          {
            style: {
              backgroundColor: '#0a1324',
              borderRadius: '18px',
              padding: '18px',
              marginBottom: '12px',
              border: '1px solid #1f3554'
            }
          },
          [
            View(
              {
                style: {
                  display: 'flex',
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '10px'
                }
              },
              [
                View(
                  {
                    style: {
                      display: 'flex',
                      flexDirection: 'column'
                    }
                  },
                  [
                    Text(
                      {
                        style: {
                          fontSize: '20px',
                          fontWeight: '700',
                          color: '#f8fafc',
                          letterSpacing: '0.4px'
                        }
                      },
                      'TG NAV'
                    ),
                    Text(
                      {
                        style: {
                          fontSize: '12px',
                          color: '#64748b',
                          marginTop: '2px'
                        }
                      },
                      'Amazfit Balance Instrument Cockpit'
                    )
                  ]
                ),
                View(
                  {
                    style: {
                      display: 'flex',
                      flexDirection: 'row',
                      alignItems: 'center',
                      backgroundColor: isConfigured ? '#06382b' : '#3d2005',
                      border: `1px solid ${isConfigured ? '#10b981' : '#f59e0b'}`,
                      padding: '5px 11px',
                      borderRadius: '14px'
                    }
                  },
                  [
                    View({
                      style: {
                        width: '7px',
                        height: '7px',
                        borderRadius: '4px',
                        backgroundColor: isConfigured ? '#34d399' : '#fbbf24',
                        marginRight: '6px'
                      }
                    }),
                    Text(
                      {
                        style: {
                          fontSize: '11px',
                          fontWeight: '700',
                          letterSpacing: '0.6px',
                          color: isConfigured ? '#34d399' : '#fbbf24'
                        }
                      },
                      isConfigured ? 'CONNECTED' : 'SETUP'
                    )
                  ]
                )
              ]
            ),
            View(
              {
                style: {
                  display: 'flex',
                  flexDirection: 'row',
                  gap: '8px',
                  marginTop: '6px'
                }
              },
              [
                statChip('PLACES', String(destinations.length), '#00d4ff'),
                statChip('PROFILE', modeLabel, mode === 'driving' ? '#c7d2fe' : mode === 'foot' ? '#34d399' : '#00d4ff'),
                statChip('VOICE', voiceLabel, voiceLang === 'off' ? '#94a3b8' : '#34d399')
              ]
            )
          ]
        ),

        // 1. Server Connection
        Section({ style: CARD_STYLE }, [
          Text({ style: SECTION_TITLE_STYLE }, 'SERVER CONNECTION'),
          TextInput({
            label: 'Rust Server URL (HTTPS)',
            placeholder: 'https://navi.yourdomain.com',
            settingsKey: 'rust_server_url',
            labelStyle: INPUT_LABEL_STYLE,
            subStyle: INPUT_SUB_STYLE
          }),
          View({ style: { height: '12px' } }),
          TextInput({
            label: 'API Key (Bearer token)',
            placeholder: 'Your server API_KEY',
            settingsKey: 'rust_api_key',
            labelStyle: INPUT_LABEL_STYLE,
            subStyle: INPUT_SUB_STYLE
          })
        ]),

        // 2. Travel Profile
        Section({ style: CARD_STYLE }, [
          Text({ style: SECTION_TITLE_STYLE }, 'TRAVEL PROFILE'),
          View(
            {
              style: {
                display: 'flex',
                flexDirection: 'row',
                gap: '8px'
              }
            },
            [
              Button({
                label: 'Motorbike',
                style: pillButtonStyle(mode === 'moto', '#0b2540', '#00d4ff'),
                onClick: () => props.settingsStorage.setItem('travel_mode', 'moto')
              }),
              Button({
                label: 'Car',
                style: pillButtonStyle(mode === 'driving', '#222063', '#818cf8'),
                onClick: () => props.settingsStorage.setItem('travel_mode', 'driving')
              }),
              Button({
                label: 'Walk',
                style: pillButtonStyle(mode === 'foot', '#06382b', '#10b981'),
                onClick: () => props.settingsStorage.setItem('travel_mode', 'foot')
              })
            ]
          )
        ]),

        // 3. Voice Guidance
        Section({ style: CARD_STYLE }, [
          Text({ style: SECTION_TITLE_STYLE }, 'VOICE GUIDANCE'),
          View(
            {
              style: {
                display: 'flex',
                flexDirection: 'row',
                gap: '8px'
              }
            },
            [
              Button({
                label: 'ไทย (TH)',
                style: pillButtonStyle(voiceLang === 'th', '#06382b', '#10b981'),
                onClick: () => props.settingsStorage.setItem('voice_lang', 'th')
              }),
              Button({
                label: 'English (EN)',
                style: pillButtonStyle(voiceLang === 'en', '#0b2540', '#00d4ff'),
                onClick: () => props.settingsStorage.setItem('voice_lang', 'en')
              }),
              Button({
                label: 'Muted',
                style: pillButtonStyle(voiceLang === 'off', '#450a0a', '#ef4444'),
                onClick: () => props.settingsStorage.setItem('voice_lang', 'off')
              })
            ]
          )
        ]),

        // 4. Quick Add Local Destination
        Section({ style: CARD_STYLE }, [
          Text({ style: SECTION_TITLE_STYLE }, 'QUICK ADD DESTINATION'),
          TextInput({
            label: 'Place Name',
            placeholder: 'e.g. Central Phuket',
            value: this.state.manualName,
            onChange: (val) => {
              this.state.manualName = val
            },
            labelStyle: INPUT_LABEL_STYLE,
            subStyle: INPUT_SUB_STYLE
          }),
          View({ style: { height: '10px' } }),
          TextInput({
            label: 'Coordinates (lat, lng)',
            placeholder: '7.8908, 98.3662',
            value: this.state.manualCoords,
            onChange: (val) => {
              this.state.manualCoords = val
            },
            labelStyle: INPUT_LABEL_STYLE,
            subStyle: INPUT_SUB_STYLE
          }),
          View({ style: { height: '12px' } }),
          Button({
            label: 'Save to Watch Cache',
            style: {
              backgroundColor: '#0284c7',
              color: '#ffffff',
              borderRadius: '10px',
              padding: '12px 16px',
              fontSize: '14px',
              fontWeight: '700'
            },
            onClick: () => this.addManualDestination(props)
          }),
          this.state.statusMsg
            ? Text(
                { style: { color: '#38bdf8', fontSize: '12px', marginTop: '8px', fontWeight: '600' } },
                this.state.statusMsg
              )
            : View({})
        ]),

        // 5. Offline Resilience & Telegram Reference
        Section({ style: CARD_STYLE }, [
          Text({ style: SECTION_TITLE_STYLE }, 'OFFLINE CACHE & TELEGRAM'),
          View(
            {
              style: {
                display: 'flex',
                flexDirection: 'row',
                alignItems: 'center',
                marginBottom: '10px'
              }
            },
            [
              View({
                style: {
                  width: '8px',
                  height: '8px',
                  borderRadius: '4px',
                  backgroundColor: offlineRoute ? '#34d399' : '#64748b',
                  marginRight: '8px'
                }
              }),
              Text(
                {
                  style: {
                    fontSize: '13px',
                    color: offlineRoute ? '#34d399' : '#94a3b8',
                    fontWeight: offlineRoute ? '600' : '400'
                  }
                },
                offlineRoute
                  ? `Backup ready: ${offlineRoute.name} (${offlineRoute.stepsCount} turns, ${offlineRoute.pointsCount} pts${
                      offlineRoute.ageMin != null ? `, ${offlineRoute.ageMin}m ago` : ''
                    })`
                  : 'Start any trip once to cache route and turns for tunnel recovery.'
              )
            ]
          ),
          Text(
            { style: { fontSize: '12px', color: '#64748b', lineHeight: '18px' } },
            'Bot commands: /key (personal watch API key), /rotatekey, /status (live ETA), /share (GPS pin), /list, /name <#> <label>, /fav <#>, /del <#>, /mode moto|car|walk'
          )
        ])
      ]
    )
  }
})
