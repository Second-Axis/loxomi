# Release 2.4

The build is **ready**, the notes are *almost* done, and the ~~old installer~~ is gone. Run `lm update` to get it, or read [the changelog](https://example.com/changelog) and https://example.com/docs.

This line ends here,
and this one follows it in the same paragraph.  
This one starts on a new line.

## What changed

- Search is faster
  - The index is kept between queries
  - Large projects open in **under a second**
    - Measured on 40,000 files
- Sign-in returns to the right page

1. Quit LM
2. Install the update
   - On a Mac, open the disk image
   - Over SSH, run the script
3. Open LM again

### Checklist

- [x] Tests pass
- [x] Notes reviewed by ***two*** people
- [ ] Published

> The first launch takes a minute.
>
> > It imports your old settings.

```sh
curl -fsSL https://example.com/install.sh | sh -s -- --channel stable --prefix "$HOME/.local" --no-modify-path
lm --version
```

---

| Platform | Size | Checked | Notes | Owner |
|:---|---:|:---:|:---|---|
| macOS | 84 MB | yes | Signed and notarized, opens without a warning | `frontend-lead` |
| Linux | 71 MB | yes | | `backend-lead` |
| Windows | 90 MB | no | Use `a \| b` in PowerShell, see [the guide](https://example.com/windows) | |

That is all for **2.4**.[^1]

[^1]: Dates are in Pacific time.
