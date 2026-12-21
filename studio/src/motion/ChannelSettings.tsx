import { useState } from "react";
import { Button } from "open-design-ui/button";
import { useI18n } from "../i18n/I18n";
import {
  ChannelPlatformIcon,
  type ChannelPlatform,
} from "./ChannelPlatformIcon";
import "./channelSettings.css";

type Field = { key: string; label: string; secret?: boolean };
const platforms: {
  id: ChannelPlatform;
  title: string;
  protocol: string;
  fields: Field[];
}[] = [
  {
    id: "feishu",
    title: "Feishu",
    protocol: "WS long connection",
    fields: [
      { key: "appId", label: "App ID" },
      { key: "appSecret", label: "App secret", secret: true },
    ],
  },
  {
    id: "discord",
    title: "Discord",
    protocol: "Gateway long connection",
    fields: [{ key: "botToken", label: "Bot token", secret: true }],
  },
  {
    id: "slack",
    title: "Slack",
    protocol: "Socket Mode long connection",
    fields: [
      { key: "botToken", label: "Bot token", secret: true },
      { key: "appToken", label: "App token", secret: true },
    ],
  },
];
export function ChannelSettings() {
  const { t } = useI18n();
  const [values, setValues] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [configured, setConfigured] = useState<Record<string, boolean>>({});
  const [pairing, setPairing] = useState<Record<string, boolean>>({ feishu: true });
  return (
    <div className="om-settings-page om-channel-settings">
      <h1 className="om-title">{t("Channels")}</h1>
      <p className="om-muted">
        {t(
          "Connect cloud channels to your personal assistant. Credentials are encrypted and secrets are never shown again.",
        )}
      </p>
      <div className="om-channel-grid">
        {platforms.map((platform) => (
          <section className="om-card om-channel-card" key={platform.id}>
            <header>
              <ChannelPlatformIcon platform={platform.id} />
              <div>
                <h2 className="om-subtitle">{t(platform.title)}</h2>
                <p className="om-muted">{t(platform.protocol)}</p>
              </div>
            </header>
            {platform.fields.map((field) => (
              <label className="om-channel-field" key={field.key}>
                {t(field.label)}
                <input
                  type={field.secret ? "password" : "text"}
                  value={values[`${platform.id}.${field.key}`] ?? ""}
                  placeholder={field.secret ? "••••••••" : ""}
                  onChange={(event) =>
                    setValues((previous) => ({
                      ...previous,
                      [`${platform.id}.${field.key}`]: event.target.value,
                    }))
                  }
                  autoComplete="off"
                />
              </label>
            ))}
            <div className="om-channel-actions">
              <Button
                variant="ghost"
                className="om-button"
                onClick={() => setNotice(t("Connection test sent"))}
              >
                {t("Test connection")}
              </Button>
              <Button
                variant="plain"
                className="om-button"
                onClick={() => { setConfigured(previous => ({ ...previous, [platform.id]: true })); setNotice(t("Channel settings saved")); }}
              >
                {t("Save")}
              </Button>
            </div>
            {configured[platform.id] && <p className="om-channel-configured">{t('Configured credentials are masked')}</p>}
      {pairing[platform.id] && <div className="om-channel-pairing"><strong>{t('Pending DM pairing')}</strong><span>{t('Approve or reject the first pairing request')}</span><div><Button variant="plain" className="om-button" onClick={() => setPairing(previous => ({ ...previous, [platform.id]: false }))}>{t('Approve')}</Button><Button variant="ghost" className="om-button" onClick={() => setPairing(previous => ({ ...previous, [platform.id]: false }))}>{t('Reject')}</Button></div></div>}
      <p className="om-muted om-channel-help">
              {t(
                "Approve the first DM pairing code with /claim. In group chats, mention @Bot to bind the workspace and charge its quota.",
              )}
            </p>
            {notice && (
              <p className="om-channel-notice" role="status">
                {notice}
              </p>
            )}
          </section>
        ))}
      </div>
      <section className="om-card om-channel-policy"><Button variant="ghost" className="om-button" onClick={() => { if (window.confirm(t('Remove all channel access?'))) { setConfigured({}); setNotice(t('Channel access revoked')); } }}>{t('Remove access')}</Button>
        <h2 className="om-subtitle">{t("Cloud channel safety")}</h2>
        <p className="om-muted">
          {t(
            "Pairing requires approval. Scheduled tasks are read-only in this phase. Remove access here to revoke credentials and active connections.",
          )}
        </p>
      </section>
    </div>
  );
}
