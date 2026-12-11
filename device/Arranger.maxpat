{
	"patcher": {
		"fileversion": 1,
		"appversion": {
			"major": 9,
			"minor": 1,
			"revision": 4,
			"architecture": "x64",
			"modernui": 1
		},
		"classnamespace": "box",
		"rect": [
			342,
			700,
			320,
			120
		],
		"openinpresentation": 1,
		"boxes": [
			{
				"box": {
					"id": "obj-build",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						24,
						45,
						220,
						20
					],
					"presentation": 0,
					"text": "shell u9-shell-4"
				}
			},
			{
				"box": {
					"id": "obj-status",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						470,
						250,
						240,
						20
					],
					"presentation": 1,
					"presentation_rect": [
						8,
						8,
						300,
						20
					],
					"text": "starting production runtime"
				}
			},
			{
				"box": {
					"id": "obj-plugin",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 2,
					"outlettype": [
						"signal",
						"signal"
					],
					"patching_rect": [
						24,
						110,
						48,
						22
					],
					"text": "plugin~"
				}
			},
			{
				"box": {
					"id": "obj-plugout",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 2,
					"outlettype": [
						"signal",
						"signal"
					],
					"patching_rect": [
						24,
						400,
						55,
						22
					],
					"text": "plugout~"
				}
			},
			{
				"box": {
					"id": "obj-thisdevice",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 3,
					"outlettype": [
						"bang",
						"int",
						"int"
					],
					"patching_rect": [
						130,
						110,
						95,
						22
					],
					"text": "live.thisdevice"
				}
			},
			{
				"box": {
					"id": "obj-trigger",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 3,
					"outlettype": [
						"bang",
						"bang",
						"bang"
					],
					"patching_rect": [
						130,
						150,
						58,
						22
					],
					"text": "t b b b"
				}
			},
			{
				"box": {
					"id": "obj-delay-probe",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"patching_rect": [
						130,
						190,
						68,
						22
					],
					"text": "delay 1000"
				}
			},
			{
				"box": {
					"id": "obj-probe",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						130,
						190,
						44,
						22
					],
					"text": "probe"
				}
			},
			{
				"box": {
					"id": "obj-plan-ready-bang",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"patching_rect": [
						24,
						190,
						68,
						22
					],
					"text": "t b"
				}
			},
			{
				"box": {
					"filename": "src/lom-bridge/spike-v8.js",
					"id": "obj-v8",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						130,
						230,
						190,
						22
					],
					"saved_object_attributes": {
						"parameter_enable": 0
					},
					"text": "v8 src/lom-bridge/spike-v8.js",
					"textfile": {
						"filename": "src/lom-bridge/spike-v8.js",
						"flags": 0,
						"embed": 0,
						"autowatch": 1
					}
				}
			},
			{
				"box": {
					"id": "obj-start-node",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						250,
						190,
						42,
						22
					],
					"text": "start"
				}
			},
			{
				"box": {
					"id": "obj-node",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 2,
					"outlettype": [
						"",
						""
					],
					"patching_rect": [
						250,
						230,
						330,
						22
					],
					"saved_object_attributes": {
						"autostart": 1,
						"defer": 0,
						"node_bin_path": "",
						"npm_bin_path": "",
						"watch": 0
					},
					"text": "node.script src/server-runtime.mjs @autostart 1 @watch 0",
					"textfile": {
						"filename": "src/server-runtime.mjs",
						"flags": 0,
						"embed": 0,
						"autowatch": 1
					}
				}
			},
			{
				"box": {
					"id": "obj-node-route",
					"maxclass": "newobj",
					"numinlets": 3,
					"numoutlets": 3,
					"outlettype": [
						"",
						"",
						""
					],
					"patching_rect": [
						250,
						270,
						220,
						22
					],
					"text": "route adapter_command set_plan_blob"
				}
			},
			{
				"box": {
					"id": "obj-node-lifecycle",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						590,
						270,
						170,
						22
					],
					"text": "print arranger-node-lifecycle"
				}
			},
			{
				"box": {
					"id": "obj-route",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 9,
					"outlettype": [
						"",
						"",
						"",
						"",
						"",
						"",
						"",
						"",
						""
					],
					"patching_rect": [
						230,
						290,
						680,
						22
					],
					"text": "route bridge_ready bridge_error server_ready server_stopped shutdown_bridge stop_node_script server_error open_editor_url"
				}
			},
			{
				"box": {
					"id": "obj-shutdown-v8",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						130,
						290,
						64,
						22
					],
					"text": "shutdown"
				}
			},
			{
				"box": {
					"id": "obj-stop-node",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						590,
						330,
						63,
						22
					],
					"text": "script stop"
				}
			},
			{
				"box": {
					"id": "obj-prepend",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						470,
						330,
						78,
						22
					],
					"text": "prepend set"
				}
			},
			{
				"box": {
					"id": "obj-plan-prepend",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						250,
						370,
						112,
						22
					],
					"text": "prepend plan_blob"
				}
			},
			{
				"box": {
					"id": "obj-plugsync",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 9,
					"outlettype": [
						"int",
						"int",
						"int",
						"float",
						"list",
						"float",
						"float",
						"int",
						"int"
					],
					"patching_rect": [
						390,
						110,
						70,
						22
					],
					"text": "plugsync~"
				}
			},
			{
				"box": {
					"id": "obj-transport-snapshot",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"patching_rect": [
						390,
						150,
						82,
						22
					],
					"text": "metro 30"
				}
			},
			{
				"box": {
					"id": "obj-start-transport",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						475,
						110,
						30,
						22
					],
					"text": "1"
				}
			},
			{
				"box": {
					"id": "obj-stop-transport",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						475,
						150,
						30,
						22
					],
					"text": "0"
				}
			},
			{
				"box": {
					"id": "obj-transport-prepend",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						390,
						190,
						142,
						22
					],
					"text": "prepend transport_clock"
				}
			},
			{
				"box": {
					"id": "obj-transport-bar-prepend",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						750,
						110,
						140,
						22
					],
					"text": "prepend transport_bar"
				}
			},
			{
				"box": {
					"id": "obj-transport-beat-prepend",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						750,
						140,
						140,
						22
					],
					"text": "prepend transport_beat"
				}
			},
			{
				"box": {
					"id": "obj-transport-fraction-prepend",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						750,
						170,
						160,
						22
					],
					"text": "prepend transport_fraction"
				}
			},
			{
				"box": {
					"id": "obj-transport-signature-prepend",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						750,
						200,
						165,
						22
					],
					"text": "prepend transport_signature"
				}
			},
			{
				"box": {
					"id": "obj-transport-flags-prepend",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						750,
						230,
						145,
						22
					],
					"text": "prepend transport_flags"
				}
			},
			{
				"box": {
					"id": "obj-banks",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						590,
						110,
						66,
						22
					],
					"text": "live.banks"
				}
			},
			{
				"box": {
					"id": "obj-delay-banks",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"patching_rect": [
						590,
						150,
						72,
						22
					],
					"text": "delay 1500"
				}
			},
			{
				"box": {
					"id": "obj-configure-banks",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						590,
						190,
						1100,
						22
					],
					"text": "edit 0 Transport 0 - 1 - 2 - 3 - 4 - 5 - 6 - 7 - @buttons 0 - 1 Start 2 \"Pause / Resume\" 3 \"Restart Set\" 4 \"Previous Song\" 5 \"Next Song\" 6 Panic 7 \"Restart Song\", edit 1 Performance 0 - 1 - 2 Monitor 3 - 4 - 5 - 6 - 7 - @buttons 0 - 1 \"Hold Section\" 2 Continue 3 \"Restart Song\" 4 \"Open Editor\" 5 Panic 6 - 7 -"
				}
			},
			{
				"box": {
					"id": "obj-open-editor",
					"maxclass": "textbutton",
					"numinlets": 1,
					"numoutlets": 3,
					"outlettype": [
						"",
						"",
						"int"
					],
					"patching_rect": [
						650,
						110,
						100,
						24
					],
					"presentation": 1,
					"presentation_rect": [
						8,
						34,
						120,
						30
					],
					"text": "Open Editor"
				}
			},
			{
				"box": {
					"id": "obj-open-editor-message",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						650,
						150,
						78,
						22
					],
					"text": "open_editor"
				}
			},
			{
				"box": {
					"id": "obj-launch-browser",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						740,
						330,
						150,
						35
					],
					"text": ";\rmax launchbrowser $1"
				}
			},
			{
				"box": {
					"id": "obj-control-start",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						24,
						370,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Start",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Start",
							"parameter_type": 2
						}
					},
					"varname": "arranger_start"
				}
			},
			{
				"box": {
					"id": "obj-message-start",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						24,
						400,
						100,
						22
					],
					"text": "controller start"
				}
			},
			{
				"box": {
					"id": "obj-control-toggle",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						100,
						370,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Pause / Resume",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Pause / Resume",
							"parameter_type": 2
						}
					},
					"varname": "arranger_toggle"
				}
			},
			{
				"box": {
					"id": "obj-message-toggle",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						130,
						400,
						110,
						22
					],
					"text": "controller toggle"
				}
			},
			{
				"box": {
					"id": "obj-control-reset",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						176,
						370,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Restart Set",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Restart Set",
							"parameter_type": 2
						}
					},
					"varname": "arranger_reset"
				}
			},
			{
				"box": {
					"id": "obj-message-reset",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						246,
						400,
						100,
						22
					],
					"text": "controller reset"
				}
			},
			{
				"box": {
					"id": "obj-control-previous",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						252,
						370,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Previous Song",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Previous Song",
							"parameter_type": 2
						}
					},
					"varname": "arranger_previous"
				}
			},
			{
				"box": {
					"id": "obj-message-previous",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						352,
						400,
						116,
						22
					],
					"text": "controller previous"
				}
			},
			{
				"box": {
					"id": "obj-control-next",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						328,
						370,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Next Song",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Next Song",
							"parameter_type": 2
						}
					},
					"varname": "arranger_next"
				}
			},
			{
				"box": {
					"id": "obj-message-next",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						474,
						400,
						108,
						22
					],
					"text": "controller next"
				}
			},
			{
				"box": {
					"id": "obj-control-hold",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						24,
						270,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Hold Section",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Hold Section",
							"parameter_type": 2
						}
					},
					"varname": "arranger_hold"
				}
			},
			{
				"box": {
					"id": "obj-message-hold",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						24,
						330,
						94,
						22
					],
					"text": "controller hold"
				}
			},
			{
				"box": {
					"id": "obj-control-continue",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						100,
						270,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Continue",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Continue",
							"parameter_type": 2
						}
					},
					"varname": "arranger_continue"
				}
			},
			{
				"box": {
					"id": "obj-message-continue",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						126,
						330,
						112,
						22
					],
					"text": "controller continue"
				}
			},
			{
				"box": {
					"id": "obj-control-skip",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						176,
						270,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Skip Section",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Skip Section",
							"parameter_type": 2
						}
					},
					"varname": "arranger_skip"
				}
			},
			{
				"box": {
					"id": "obj-message-skip",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						246,
						330,
						92,
						22
					],
					"text": "controller skip"
				}
			},
			{
				"box": {
					"id": "obj-control-panic",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						404,
						270,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Panic",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Panic",
							"parameter_type": 2
						}
					},
					"varname": "arranger_panic"
				}
			},
			{
				"box": {
					"id": "obj-message-panic",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						580,
						330,
						98,
						22
					],
					"text": "controller panic"
				}
			},
			{
				"box": {
					"id": "obj-plan",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 3,
					"outlettype": [
						"",
						"",
						""
					],
					"patching_rect": [
						130,
						330,
						100,
						22
					],
					"restore": [
						123,
						125
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_invisible": 1,
							"parameter_longname": "Arranger Plan Blob",
							"parameter_modmode": 0,
							"parameter_shortname": "Plan Blob",
							"parameter_type": 3
						}
					},
					"saved_object_attributes": {
						"parameter_enable": 1,
						"parameter_mappable": 0
					},
					"text": "pattr plan_blob",
					"varname": "plan_blob"
				}
			},
			{
				"box": {
					"id": "obj-control-restartsong",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						460,
						270,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Restart Song",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Restart Song",
							"parameter_type": 2
						}
					},
					"varname": "arranger_obj-control-restartsong"
				}
			},
			{
				"box": {
					"id": "obj-message-restartsong",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						490,
						300,
						160,
						22
					],
					"text": "controller restartsong"
				}
			},
			{
				"box": {
					"id": "obj-control-openeditor",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						490,
						270,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Open Editor",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Open Editor",
							"parameter_type": 2
						}
					},
					"varname": "arranger_obj-control-openeditor"
				}
			},
			{
				"box": {
					"id": "obj-pf7-transport-gate",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						750,
						170,
						60,
						22
					],
					"text": "gate"
				}
			},
			{
				"box": {
					"id": "obj-pf7-runtime-ready",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 2,
					"outlettype": [
						"",
						""
					],
					"patching_rect": [
						750,
						300,
						130,
						22
					],
					"text": "route runtime_ready"
				}
			},
			{
				"box": {
					"id": "obj-control-soundcheck",
					"maxclass": "live.button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"parameter_enable": 1,
					"patching_rect": [
						460,
						270,
						20,
						20
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_button_mode": "Trigger",
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Sound Check",
							"parameter_mmax": 1,
							"parameter_modmode": 0,
							"parameter_shortname": "Sound Check",
							"parameter_type": 2
						}
					},
					"varname": "arranger_obj-control-soundcheck"
				}
			},
			{
				"box": {
					"id": "obj-message-soundcheck",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						490,
						300,
						160,
						22
					],
					"text": "controller soundcheck"
				}
			},
			{
				"box": {
					"id": "obj-control-monitor",
					"maxclass": "live.menu",
					"numinlets": 1,
					"numoutlets": 3,
					"outlettype": [
						"",
						"",
						"float"
					],
					"parameter_enable": 1,
					"patching_rect": [
						640,
						270,
						100,
						15
					],
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_enum": [
								"Off",
								"MIDI 1",
								"MIDI 2",
								"MIDI 3",
								"MIDI 4",
								"MIDI 5",
								"MIDI 6",
								"MIDI 7",
								"MIDI 8"
							],
							"parameter_initial": [
								0
							],
							"parameter_longname": "Monitor",
							"parameter_mmax": 8,
							"parameter_modmode": 0,
							"parameter_shortname": "Monitor",
							"parameter_type": 2
						}
					},
					"varname": "arranger_obj-control-monitor"
				}
			},
			{
				"box": {
					"id": "obj-prepend-monitor",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						640,
						300,
						166,
						22
					],
					"text": "prepend controller_monitor"
				}
			},
			{
				"box": {
					"id": "obj-s2g-monitor-menu-route",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 2,
					"outlettype": [
						"",
						""
					],
					"patching_rect": [
						900,
						300,
						120,
						22
					],
					"text": "route monitor_menu"
				}
			},
			{
				"box": {
					"id": "obj-s2g-monitor-menu-set",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						900,
						330,
						80,
						22
					],
					"text": "prepend set"
				}
			},
			{
				"box": {
					"id": "obj-banks-trigger",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 2,
					"outlettype": [
						"bang",
						"bang"
					],
					"patching_rect": [
						590,
						170,
						40,
						22
					],
					"text": "t b b"
				}
			},
			{
				"box": {
					"id": "obj-banks-getcount",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						680,
						190,
						60,
						22
					],
					"text": "getcount"
				}
			},
			{
				"box": {
					"id": "obj-banks-count",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 2,
					"outlettype": [
						"",
						""
					],
					"patching_rect": [
						680,
						230,
						80,
						22
					],
					"text": "route count"
				}
			},
			{
				"box": {
					"id": "obj-banks-needs-performance",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						680,
						260,
						130,
						22
					],
					"text": "if $i1 < 2 then bang"
				}
			},
			{
				"box": {
					"id": "obj-create-performance-bank",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						680,
						290,
						900,
						22
					],
					"text": "new 1 Performance - - Monitor - - - - - @buttons - \"Hold Section\" Continue \"Restart Song\" \"Open Editor\" Panic - -"
				}
			}
		],
		"lines": [
			{
				"patchline": {
					"destination": [
						"obj-message-start",
						0
					],
					"source": [
						"obj-control-start",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-start",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-toggle",
						0
					],
					"source": [
						"obj-control-toggle",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-toggle",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-reset",
						0
					],
					"source": [
						"obj-control-reset",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-reset",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-previous",
						0
					],
					"source": [
						"obj-control-previous",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-previous",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-next",
						0
					],
					"source": [
						"obj-control-next",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-next",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-open-editor-message",
						0
					],
					"source": [
						"obj-open-editor",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-open-editor-message",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-launch-browser",
						0
					],
					"source": [
						"obj-route",
						7
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-delay-banks",
						0
					],
					"order": 2,
					"source": [
						"obj-thisdevice",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-banks",
						0
					],
					"source": [
						"obj-configure-banks",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-hold",
						0
					],
					"source": [
						"obj-control-hold",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-hold",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-continue",
						0
					],
					"source": [
						"obj-control-continue",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-continue",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-skip",
						0
					],
					"source": [
						"obj-control-skip",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-skip",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-panic",
						0
					],
					"source": [
						"obj-control-panic",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-panic",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-plan",
						0
					],
					"source": [
						"obj-plan-ready-bang",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-probe",
						0
					],
					"source": [
						"obj-delay-probe",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node-lifecycle",
						0
					],
					"source": [
						"obj-node",
						1
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node-route",
						0
					],
					"source": [
						"obj-node",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-plan",
						0
					],
					"source": [
						"obj-node-route",
						1
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-route",
						0
					],
					"source": [
						"obj-node-route",
						2
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-v8",
						0
					],
					"source": [
						"obj-node-route",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-plan-prepend",
						0
					],
					"source": [
						"obj-plan",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-plan-prepend",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-plugout",
						1
					],
					"source": [
						"obj-plugin",
						1
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-plugout",
						0
					],
					"source": [
						"obj-plugin",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-transport-prepend",
						0
					],
					"source": [
						"obj-plugsync",
						6
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-status",
						0
					],
					"source": [
						"obj-prepend",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-v8",
						0
					],
					"source": [
						"obj-probe",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-prepend",
						0
					],
					"order": 0,
					"source": [
						"obj-route",
						2
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-prepend",
						0
					],
					"source": [
						"obj-route",
						1
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-prepend",
						0
					],
					"source": [
						"obj-route",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-probe",
						0
					],
					"order": 1,
					"source": [
						"obj-route",
						2
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-shutdown-v8",
						0
					],
					"order": 1,
					"source": [
						"obj-route",
						4
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-stop-node",
						0
					],
					"source": [
						"obj-route",
						5
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-stop-transport",
						0
					],
					"order": 0,
					"source": [
						"obj-route",
						4
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-v8",
						0
					],
					"source": [
						"obj-shutdown-v8",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-start-node",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-transport-snapshot",
						0
					],
					"source": [
						"obj-start-transport",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-stop-node",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-transport-snapshot",
						0
					],
					"source": [
						"obj-stop-transport",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-start-transport",
						0
					],
					"order": 0,
					"source": [
						"obj-thisdevice",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-trigger",
						0
					],
					"order": 1,
					"source": [
						"obj-thisdevice",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-v8",
						0
					],
					"source": [
						"obj-transport-prepend",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-transport-bar-prepend",
						0
					],
					"source": [
						"obj-plugsync",
						1
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-transport-beat-prepend",
						0
					],
					"source": [
						"obj-plugsync",
						2
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-transport-fraction-prepend",
						0
					],
					"source": [
						"obj-plugsync",
						3
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-transport-signature-prepend",
						0
					],
					"source": [
						"obj-plugsync",
						4
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-transport-flags-prepend",
						0
					],
					"source": [
						"obj-plugsync",
						8
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-plugsync",
						0
					],
					"source": [
						"obj-transport-snapshot",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-plan-ready-bang",
						0
					],
					"order": 2,
					"source": [
						"obj-route",
						2
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-delay-probe",
						0
					],
					"source": [
						"obj-trigger",
						1
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-start-node",
						0
					],
					"source": [
						"obj-trigger",
						2
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"order": 0,
					"source": [
						"obj-v8",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-route",
						0
					],
					"order": 1,
					"source": [
						"obj-v8",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-restartsong",
						0
					],
					"source": [
						"obj-control-restartsong",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-restartsong",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-open-editor-message",
						0
					],
					"source": [
						"obj-control-openeditor",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-pf7-transport-gate",
						1
					],
					"source": [
						"obj-transport-bar-prepend",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-pf7-transport-gate",
						1
					],
					"source": [
						"obj-transport-beat-prepend",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-pf7-transport-gate",
						1
					],
					"source": [
						"obj-transport-fraction-prepend",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-pf7-transport-gate",
						1
					],
					"source": [
						"obj-transport-signature-prepend",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-pf7-transport-gate",
						1
					],
					"source": [
						"obj-transport-flags-prepend",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-pf7-transport-gate",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-pf7-runtime-ready",
						0
					],
					"source": [
						"obj-node",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-pf7-transport-gate",
						0
					],
					"source": [
						"obj-pf7-runtime-ready",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-message-soundcheck",
						0
					],
					"source": [
						"obj-control-soundcheck",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-message-soundcheck",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-prepend-monitor",
						0
					],
					"source": [
						"obj-control-monitor",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-node",
						0
					],
					"source": [
						"obj-prepend-monitor",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-s2g-monitor-menu-route",
						0
					],
					"source": [
						"obj-node",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-s2g-monitor-menu-set",
						0
					],
					"source": [
						"obj-s2g-monitor-menu-route",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-control-monitor",
						0
					],
					"source": [
						"obj-s2g-monitor-menu-set",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-banks-trigger",
						0
					],
					"source": [
						"obj-delay-banks",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-banks-getcount",
						0
					],
					"source": [
						"obj-banks-trigger",
						1
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-banks",
						0
					],
					"source": [
						"obj-banks-getcount",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-banks-count",
						0
					],
					"source": [
						"obj-banks",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-banks-needs-performance",
						0
					],
					"source": [
						"obj-banks-count",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-create-performance-bank",
						0
					],
					"source": [
						"obj-banks-needs-performance",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-banks",
						0
					],
					"source": [
						"obj-create-performance-bank",
						0
					]
				}
			},
			{
				"patchline": {
					"destination": [
						"obj-configure-banks",
						0
					],
					"source": [
						"obj-banks-trigger",
						0
					]
				}
			}
		],
		"parameters": {
			"obj-control-start": [
				"Start",
				"Start",
				0
			],
			"obj-control-toggle": [
				"Pause / Resume",
				"Pause / Resume",
				0
			],
			"obj-control-reset": [
				"Restart Set",
				"Restart Set",
				0
			],
			"obj-control-previous": [
				"Previous Song",
				"Previous Song",
				0
			],
			"obj-control-next": [
				"Next Song",
				"Next Song",
				0
			],
			"obj-control-hold": [
				"Hold Section",
				"Hold Section",
				0
			],
			"obj-control-continue": [
				"Continue",
				"Continue",
				0
			],
			"obj-control-skip": [
				"Skip Section",
				"Skip Section",
				0
			],
			"obj-control-panic": [
				"Panic",
				"Panic",
				0
			],
			"obj-plan": [
				"Arranger Plan Blob",
				"Plan Blob",
				0
			],
			"parameterbanks": {
				"0": {
					"index": 0,
					"name": "Transport",
					"parameters": [
						"-",
						"-",
						"-",
						"-",
						"-",
						"-",
						"-",
						"-"
					],
					"buttons": [
						"-",
						"Start",
						"Pause / Resume",
						"Restart Set",
						"Previous Song",
						"Next Song",
						"Panic",
						"Restart Song"
					]
				},
				"1": {
					"index": 1,
					"name": "Performance",
					"parameters": [
						"-",
						"-",
						"Monitor",
						"-",
						"-",
						"-",
						"-",
						"-"
					],
					"buttons": [
						"-",
						"Hold Section",
						"Continue",
						"Restart Song",
						"Open Editor",
						"Panic",
						"-",
						"-"
					]
				}
			},
			"inherited_shortname": 1,
			"obj-control-restartsong": [
				"Restart Song",
				"Restart Song",
				0
			],
			"obj-control-openeditor": [
				"Open Editor",
				"Open Editor",
				0
			],
			"obj-control-soundcheck": [
				"Sound Check",
				"Sound Check",
				0
			],
			"obj-control-monitor": [
				"Monitor",
				"Monitor",
				0
			]
		},
		"autosave": 0,
		"oscreceiveudpport": 0
	}
}
