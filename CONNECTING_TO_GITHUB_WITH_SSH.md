# Connecting to GitHub with SSH

This repository uses a dedicated Ed25519 key for GitHub:

- Private key: `~/.ssh/id_ed25519_github`
- Public key: `~/.ssh/id_ed25519_github.pub`

## Add the key to GitHub

1. Copy the public key:

   ```bash
   pbcopy < ~/.ssh/id_ed25519_github.pub
   ```

2. Open https://github.com/settings/keys and select **New SSH key**.
3. Paste the key and add it.

## Configure SSH

Add this entry to `~/.ssh/config`:

```ssh-config
Host github.com
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_ed25519_github
  IdentitiesOnly yes
```

Then switch this repository to SSH and verify the connection:

```bash
git remote set-url origin git@github.com:harshuit23/website.git
ssh -T git@github.com
git push -u origin 29122026
```
