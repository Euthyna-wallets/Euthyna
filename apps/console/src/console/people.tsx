/**
 * People as the console shows them: a name when they gave one, else their address in short. A click
 * opens what the person is linked to (wallets, passkeys, a proved email), each address copyable.
 * The vaults name people by a signer (`evm:0x…`, `solana:…`, a NEAR account): `findPerson` maps one
 * back to the organization's people; one that is no one's shows as its address.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { peopleApi, type Person } from "./pages/SettingsPage.js";
import { Address, Tag, short } from "./ui.js";

export function usePeople() {
  return useQuery({ queryKey: ["people"], queryFn: peopleApi.list, staleTime: 60_000 });
}

/** The forms a vault or a role may use for one of the person's wallets. */
export function identityKeys(person: Pick<Person, "wallets">): string[] {
  return person.wallets.flatMap((wallet) =>
    wallet.kind === "near" ? [wallet.id] : wallet.kind === "evm" ? [`evm:${wallet.id.toLowerCase()}`, wallet.id.toLowerCase()] : [`solana:${wallet.id}`, wallet.id],
  );
}

/** The bare address of a signer string (`evm:0x…` → `0x…`), for showing and copying. */
export function bareAddress(signer: string): string {
  const match = /^(?:evm|solana|near):(.+)$/.exec(signer);
  return match ? match[1]! : signer;
}

export function findPerson(address: string, people: Person[] | undefined): Person | null {
  if (!people) return null;
  const wanted = address.startsWith("evm:") || /^0x[0-9a-fA-F]{40}$/.test(address) ? address.toLowerCase() : address;
  return people.find((person) => identityKeys(person).includes(wanted)) ?? null;
}

/** A person's name if they gave one: not one of their own addresses, which is the default name. */
export function nameOf(person: Pick<Person, "name" | "wallets"> | null): string | null {
  if (!person) return null;
  const name = person.name.trim();
  if (!name) return null;
  const addresses = person.wallets.map((wallet) => wallet.id.toLowerCase());
  return addresses.includes(name.toLowerCase()) ? null : name;
}

const WALLET_LABEL = { near: "NEAR", evm: "EVM", solana: "Solana" } as const;

/** What a person is linked to: their wallets, passkeys and proved email. */
export function PersonDetails({ person, address }: { person: Person | null; address?: string }) {
  if (!person) {
    return (
      <div className="kl-person-card">
        {address ? <Address value={bareAddress(address)} keep={8} /> : null}
        <span className="kl-small kl-muted">Not a person of this organization.</span>
      </div>
    );
  }
  return (
    <div className="kl-person-card">
      <span className="kl-row">
        <strong>{nameOf(person) ?? "No name yet"}</strong>
        {person.you ? <Tag>You</Tag> : null}
        <span className="kl-label">{person.role}</span>
      </span>
      {person.wallets.map((wallet) => (
        <span key={`${wallet.kind}:${wallet.id}`} className="kl-kv-line">
          <span className="kl-label">{WALLET_LABEL[wallet.kind]}</span>
          <Address value={wallet.id} keep={8} />
        </span>
      ))}
      {person.email ? (
        <span className="kl-kv-line">
          <span className="kl-label">Email</span>
          <span className="kl-ellipsis" title={person.email}>{person.email}</span>
        </span>
      ) : null}
      <span className="kl-kv-line">
        <span className="kl-label">Passkeys</span>
        <span>{person.device_keys}</span>
      </span>
    </div>
  );
}

/**
 * A person named by an address (or a person record): their name, else the address in short. Clicking
 * it shows what they are linked to. `label` is a name the account gave this address, if any.
 */
export function PersonName({ address, person: given, label }: { address?: string; person?: Person; label?: string }) {
  const people = usePeople();
  const person = given ?? (address ? findPerson(address, people.data?.data) : null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const name = nameOf(person) ?? (label && !/^(0x|evm:|solana:)/i.test(label) ? label : null);
  const shown = name ?? (address ? short(bareAddress(address), 6) : person?.wallets[0] ? short(person.wallets[0].id, 6) : "Unnamed");
  return (
    <span className="kl-person" ref={box}>
      <button type="button" className={name ? "kl-person-name" : "kl-person-name kl-code"} aria-expanded={open} title={address ? bareAddress(address) : undefined} onClick={() => setOpen((value) => !value)}>
        {shown}
      </button>
      {person?.you ? <Tag>You</Tag> : null}
      {open ? (
        <span className="kl-popover" role="dialog" aria-label={`About ${shown}`}>
          <PersonDetails person={person} {...(address ? { address } : {})} />
        </span>
      ) : null}
    </span>
  );
}
