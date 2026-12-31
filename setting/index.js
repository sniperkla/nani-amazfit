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
    this.state.statusMsg = `Added "${name}"`
  },

  build(props) {
    this.state.props = props
    const destinations = this.getDestinations(props)
    const mode = cleanValue(props.settingsStorage.getItem('travel_mode')) || 'moto'
    const voiceLang = cleanValue(props.settingsStorage.getItem('voice_lang')) || 'th'

    return View(
      {
        style: {
          padding: '16px',
          backgroundColor: '#f8fafc',
          minHeight: '100%'
        }
      },
      [
        Text(
          {
            style: {
              fontSize: '20px',
              fontWeight: '700',
              color: '#0f172a',
              marginBottom: '4px'
            }
          },
          'TG Nav — Production Rust Engine'
        ),
        Text(
          {
            style: {
              fontSize: '13px',
              color: '#475569',
              marginBottom: '16px'
            }
          },
          'Connect to your Rust navigation server for 24/7 Telegram sync, road-snapping, and auto-rerouting.'
        ),

        Section(
          {
            style: {
              backgroundColor: '#ffffff',
              borderRadius: '12px',
              padding: '14px',
              marginBottom: '14px'
            }
          },
          [
            Text({ style: { fontWeight: '700', fontSize: '15px', marginBottom: '8px' } }, '1. Rust Server Connection'),
            TextInput({
              label: 'Server URL (HTTPS recommended)',
              placeholder: 'https://nav.yourdomain.com',
              settingsKey: 'rust_server_url',
              labelStyle: { fontSize: '13px', color: '#334155', marginBottom: '4px' },
              subStyle: {
                color: '#0f172a',
                fontSize: '14px',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                padding: '8px'
              }
            }),
            View({ style: { height: '10px' } }),
            TextInput({
              label: 'API Key (Bearer token from server .env)',
              placeholder: 'your-secret-api-key',
              settingsKey: 'rust_api_key',
              labelStyle: { fontSize: '13px', color: '#334155', marginBottom: '4px' },
              subStyle: {
                color: '#0f172a',
                fontSize: '14px',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                padding: '8px'
              }
            })
          ]
        ),

        Section(
          {
            style: {
              backgroundColor: '#ffffff',
              borderRadius: '12px',
              padding: '14px',
              marginBottom: '14px'
            }
          },
          [
            Text({ style: { fontWeight: '700', fontSize: '15px', marginBottom: '8px' } }, '2. Default Travel Mode'),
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
                  style: {
                    flex: 1,
                    backgroundColor: mode === 'moto' ? '#0284c7' : '#e2e8f0',
                    color: mode === 'moto' ? '#ffffff' : '#334155',
                    borderRadius: '8px',
                    padding: '8px',
                    fontSize: '13px'
                  },
                  onClick: () => props.settingsStorage.setItem('travel_mode', 'moto')
                }),
                Button({
                  label: 'Car',
                  style: {
                    flex: 1,
                    backgroundColor: mode === 'driving' ? '#0284c7' : '#e2e8f0',
                    color: mode === 'driving' ? '#ffffff' : '#334155',
                    borderRadius: '8px',
                    padding: '8px',
                    fontSize: '13px'
                  },
                  onClick: () => props.settingsStorage.setItem('travel_mode', 'driving')
                }),
                Button({
                  label: 'Walk',
                  style: {
                    flex: 1,
                    backgroundColor: mode === 'foot' ? '#0284c7' : '#e2e8f0',
                    color: mode === 'foot' ? '#ffffff' : '#334155',
                    borderRadius: '8px',
                    padding: '8px',
                    fontSize: '13px'
                  },
                  onClick: () => props.settingsStorage.setItem('travel_mode', 'foot')
                })
              ]
            )
          ]
        ),

        Section(
          {
            style: {
              backgroundColor: '#ffffff',
              borderRadius: '12px',
              padding: '14px',
              marginBottom: '14px'
            }
          },
          [
            Text({ style: { fontWeight: '700', fontSize: '15px', marginBottom: '8px' } }, '3. Voice Navigation Sound'),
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
                  style: {
                    flex: 1,
                    backgroundColor: voiceLang === 'th' ? '#0284c7' : '#e2e8f0',
                    color: voiceLang === 'th' ? '#ffffff' : '#334155',
                    borderRadius: '8px',
                    padding: '8px',
                    fontSize: '13px'
                  },
                  onClick: () => props.settingsStorage.setItem('voice_lang', 'th')
                }),
                Button({
                  label: 'English (EN)',
                  style: {
                    flex: 1,
                    backgroundColor: voiceLang === 'en' ? '#0284c7' : '#e2e8f0',
                    color: voiceLang === 'en' ? '#ffffff' : '#334155',
                    borderRadius: '8px',
                    padding: '8px',
                    fontSize: '13px'
                  },
                  onClick: () => props.settingsStorage.setItem('voice_lang', 'en')
                }),
                Button({
                  label: 'Muted',
                  style: {
                    flex: 1,
                    backgroundColor: voiceLang === 'off' ? '#ef4444' : '#e2e8f0',
                    color: voiceLang === 'off' ? '#ffffff' : '#334155',
                    borderRadius: '8px',
                    padding: '8px',
                    fontSize: '13px'
                  },
                  onClick: () => props.settingsStorage.setItem('voice_lang', 'off')
                })
              ]
            )
          ]
        ),

        Section(
          {
            style: {
              backgroundColor: '#ffffff',
              borderRadius: '12px',
              padding: '14px',
              marginBottom: '14px'
            }
          },
          [
            Text({ style: { fontWeight: '700', fontSize: '15px', marginBottom: '8px' } }, '4. Quick Add (Local Cache)'),
            TextInput({
              label: 'Place Name',
              placeholder: 'e.g. Uoteru Kohkeaw',
              value: this.state.manualName,
              onChange: (val) => {
                this.state.manualName = val
              },
              labelStyle: { fontSize: '13px', color: '#334155', marginBottom: '4px' },
              subStyle: {
                color: '#0f172a',
                fontSize: '14px',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                padding: '8px'
              }
            }),
            View({ style: { height: '8px' } }),
            TextInput({
              label: 'Coordinates (lat, lng)',
              placeholder: '7.9519, 98.3381',
              value: this.state.manualCoords,
              onChange: (val) => {
                this.state.manualCoords = val
              },
              labelStyle: { fontSize: '13px', color: '#334155', marginBottom: '4px' },
              subStyle: {
                color: '#0f172a',
                fontSize: '14px',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                padding: '8px'
              }
            }),
            View({ style: { height: '10px' } }),
            Button({
              label: 'Add Destination',
              style: {
                backgroundColor: '#0284c7',
                color: '#ffffff',
                borderRadius: '8px',
                padding: '10px 14px',
                fontWeight: '600'
              },
              onClick: () => this.addManualDestination(props)
            }),
            this.state.statusMsg
              ? Text({ style: { color: '#0369a1', fontSize: '12px', marginTop: '6px' } }, this.state.statusMsg)
              : View({})
          ]
        ),

        Section(
          {
            style: {
              backgroundColor: '#ffffff',
              borderRadius: '12px',
              padding: '14px'
            }
          },
          [
            Text(
              { style: { fontWeight: '700', fontSize: '15px', marginBottom: '6px' } },
              `Synced Destinations (${destinations.length})`
            ),
            Text(
              { style: { fontSize: '12px', color: '#64748b' } },
              'Send pins, links, or coordinates to your Telegram bot anytime. Use /list, /fav <#>, /del <#>, /clear in Telegram.'
            )
          ]
        )
      ]
    )
  }
})
