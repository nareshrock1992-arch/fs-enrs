// D4 test fixtures: one sample file per Config Center provider, shaped like the stock FreeSWITCH files, with
// DUMMY secrets only (generated-looking test values, never real ones). `secrets` lists every secret value in the
// file; every other value must survive masking unchanged.

export const SAMPLES = {
  vars: {
    file: 'vars.xml',
    xml: `<include>
  <!-- Preprocessor variables are set here. -->
  <X-PRE-PROCESS cmd="set" data="default_password=D4dummyVarsPw77"/>
  <X-PRE-PROCESS cmd="set" data="sound_prefix=$\${sounds_dir}/en/us/callie"/>
  <X-PRE-PROCESS cmd="set" data="domain=$\${local_ip_v4}"/>
  <X-PRE-PROCESS cmd="set" data="domain_name=$\${domain}"/>
  <X-PRE-PROCESS cmd="set" data="hold_music=local_stream://moh"/>
  <X-PRE-PROCESS cmd="set" data="use_profile=external"/>
  <X-PRE-PROCESS cmd="set" data="rtp_sdes_suites=AEAD_AES_256_GCM_8|AEAD_AES_128_GCM_8|AES_CM_256_HMAC_SHA1_80|AES_CM_128_HMAC_SHA1_80"/>
  <X-PRE-PROCESS cmd="set" data="global_codec_prefs=OPUS,G722,PCMU,PCMA,H264,VP8"/>
  <X-PRE-PROCESS cmd="set" data="outbound_caller_id_number=0000000000"/>
  <X-PRE-PROCESS cmd="set" data="zrtp_secure_media=true"/>
  <X-PRE-PROCESS cmd="set" data="external_rtp_ip=stun:stun.freeswitch.org"/>
  <X-PRE-PROCESS cmd="stun-set" data="external_sip_ip=stun:stun.freeswitch.org"/>
  <!--<X-PRE-PROCESS cmd="set" data="xmpp_server_profile=xmppc"/>-->
  <X-PRE-PROCESS cmd="set" data="internal_ssl_enable=false"/>
</include>`,
    secrets: ['D4dummyVarsPw77'],
  },
  'event-socket': {
    file: 'autoload_configs/event_socket.conf.xml',
    xml: `<configuration name="event_socket.conf" description="Socket Client">
  <settings>
    <param name="nat-map" value="false"/>
    <param name="listen-ip" value="127.0.0.1"/>
    <param name="listen-port" value="8021"/>
    <param name="password" value="D4dummyEslPw31"/>
    <!--<param name="apply-inbound-acl" value="loopback.auto"/>-->
    <!--<param name="stop-on-bind-error" value="true"/>-->
  </settings>
</configuration>`,
    secrets: ['D4dummyEslPw31'],
  },
  'switch-core': {
    file: 'autoload_configs/switch.conf.xml',
    xml: `<configuration name="switch.conf" description="Core Configuration">
  <cli-keybindings>
    <key name="1" value="help"/>
    <key name="2" value="status"/>
  </cli-keybindings>
  <default-ptimes>
  </default-ptimes>
  <settings>
    <param name="colorize-console" value="true"/>
    <param name="dialplan-timestamps" value="false"/>
    <param name="max-db-handles" value="50"/>
    <param name="db-handle-timeout" value="10"/>
    <param name="max-sessions" value="1000"/>
    <param name="sessions-per-second" value="30"/>
    <param name="loglevel" value="debug"/>
    <param name="mailer-app" value="sendmail"/>
    <param name="mailer-app-args" value="-t"/>
    <param name="dump-cores" value="yes"/>
    <param name="rtp-start-port" value="16384"/>
    <param name="rtp-end-port" value="32768"/>
    <param name="core-db-dsn" value="pgsql://hostaddr=127.0.0.1 dbname=freeswitch user=freeswitch password='D4dummyDsnPw52'"/>
    <!--<param name="rtp-enable-zrtp" value="false"/>-->
  </settings>
</configuration>`,
    secrets: ['D4dummyDsnPw52'],
  },
  acl: {
    file: 'autoload_configs/acl.conf.xml',
    xml: `<configuration name="acl.conf" description="Network Lists">
  <network-lists>
    <list name="lan" default="allow">
      <node type="deny" cidr="192.168.42.0/24"/>
      <node type="allow" cidr="192.168.42.42/32"/>
    </list>
    <list name="domains" default="deny">
      <node type="allow" domain="$\${domain}"/>
    </list>
  </network-lists>
</configuration>`,
    secrets: [],
  },
  'sip-profiles': {
    file: 'autoload_configs/sofia.conf.xml',
    xml: `<configuration name="sofia.conf" description="sofia Endpoint">
  <global_settings>
    <param name="log-level" value="0"/>
    <!-- <param name="abort-on-empty-external-ip" value="true"/> -->
    <!-- <param name="auto-restart" value="false"/> -->
    <param name="debug-presence" value="0"/>
    <!-- <param name="capture-server" value="udp:homer.domain.com:5060"/> -->
  </global_settings>
  <profiles>
    <X-PRE-PROCESS cmd="include" data="../sip_profiles/*.xml"/>
  </profiles>
</configuration>`,
    secrets: [],
  },
  conference: {
    file: 'autoload_configs/conference.conf.xml',
    xml: `<configuration name="conference.conf" description="Audio Conference">
  <caller-controls>
    <group name="default">
      <control action="mute" digits="0"/>
      <control action="deaf mute" digits="*"/>
    </group>
  </caller-controls>
  <profiles>
    <profile name="default">
      <param name="domain" value="$\${domain}"/>
      <param name="rate" value="8000"/>
      <param name="interval" value="20"/>
      <param name="energy-level" value="100"/>
      <param name="moh-sound" value="$\${hold_music}"/>
      <param name="pin" value="D4dummyPin8841"/>
      <param name="moderator-pin" value="D4dummyModPin92"/>
      <param name="pin-sound" value="conference/conf-pin.wav"/>
      <param name="bad-pin-sound" value="conference/conf-bad-pin.wav"/>
      <param name="pin-retries" value="3"/>
      <param name="caller-controls" value="default"/>
    </profile>
    <profile name="wideband">
      <param name="rate" value="16000"/>
      <param name="pin-retries" value="2"/>
    </profile>
  </profiles>
</configuration>`,
    secrets: ['D4dummyPin8841', 'D4dummyModPin92'],
  },
  'gateway:external:d4trunk': {
    file: 'sip_profiles/external/d4trunk.xml',
    xml: `<include>
  <gateway name="d4trunk">
    <param name="username" value="d4user"/>
    <param name="password" value="D4dummyTrunkPw64"/>
    <param name="realm" value="sip.example.test"/>
    <param name="proxy" value="sip.example.test"/>
    <param name="from-user" value="d4user"/>
    <param name="from-domain" value="sip.example.test"/>
    <param name="register" value="true"/>
    <param name="expire-seconds" value="600"/>
    <param name="ping" value="25"/>
    <param name="ping-max" value="3"/>
    <param name="ping-min" value="1"/>
    <param name="caller-id-in-from" value="false"/>
    <param name="extension" value="d4user"/>
    <!--<param name="auth-username" value="d4user"/>-->
  </gateway>
</include>`,
    secrets: ['D4dummyTrunkPw64'],
  },
  'dialplan:default:d4_custom.xml': {
    file: 'dialplan/default/d4_custom.xml',
    xml: `<include>
  <context name="default">
    <extension name="d4_out">
      <condition field="destination_number" expression="^9(\\d+)$">
        <action application="set" data="sip_auth_username=d4user"/>
        <action application="set" data="sip_auth_password=D4dummyDialPw15"/>
        <action application="bridge" data="{sip_auth_password=D4dummyDialPw16,origination_caller_id_number=1000}sofia/gateway/d4trunk/$1"/>
        <action application="playback" data="/usr/share/freeswitch/sounds/1700000000_d4_welcome.wav"/>
      </condition>
    </extension>
    <extension name="d4_conf">
      <condition field="destination_number" expression="^3000$">
        <action application="conference" data="d4room@default+flags{mute}"/>
      </condition>
    </extension>
  </context>
</include>`,
    secrets: ['D4dummyDialPw15', 'D4dummyDialPw16'],
  },
  // A SIP profile file (not a registered provider; read as raw text): name rule only.
  'raw:sip-profile': {
    file: 'sip_profiles/internal.xml',
    xml: `<profile name="internal">
  <settings>
    <param name="sip-port" value="$\${internal_sip_port}"/>
    <param name="tls-cert-dir" value="$\${internal_ssl_dir}"/>
    <param name="tls-passphrase" value="D4dummyTlsPass29"/>
    <param name="ext-rtp-ip" value="auto-nat"/>
    <param name="auth-calls" value="true"/>
    <param name="inbound-reg-force-matching-username" value="true"/>
  </settings>
</profile>`,
    secrets: ['D4dummyTlsPass29'],
  },
};

/** Expected masked text: each dummy secret replaced by •••• (nothing else changes). */
export const expectedMasked = (xml, secrets) => secrets.reduce((t, s) => t.split(s).join('••••'), xml);
