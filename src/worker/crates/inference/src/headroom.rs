#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Allowance {
    pub limit: u64,
    pub remaining: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Headroom {
    pub requests: Option<Allowance>,
    pub tokens: Option<Allowance>,
}

impl Headroom {
    pub fn advertised<'a>(header: impl Fn(&str) -> Option<&'a str>) -> Option<Self> {
        let allowance = |unit: &str| {
            let value = |field: &str| {
                header(&format!("x-ratelimit-{field}-{unit}"))?
                    .trim()
                    .parse::<u64>()
                    .ok()
            };
            Some(Allowance {
                limit: value("limit").filter(|limit| *limit > 0)?,
                remaining: value("remaining")?,
            })
        };
        let found = Self {
            requests: allowance("requests"),
            tokens: allowance("tokens"),
        };
        (found != Self::default()).then_some(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    fn allowance(limit: u64, remaining: u64) -> Option<Allowance> {
        Some(Allowance { limit, remaining })
    }

    #[rstest]
    #[case::both(
        &[("x-ratelimit-limit-requests", "1500"), ("x-ratelimit-remaining-requests", " 1200"),
          ("x-ratelimit-limit-tokens", "1000000"), ("x-ratelimit-remaining-tokens", "0")],
        Some(Headroom { requests: allowance(1500, 1200), tokens: allowance(1_000_000, 0) })
    )]
    #[case::requests_only(
        &[("x-ratelimit-limit-requests", "60"), ("x-ratelimit-remaining-requests", "59")],
        Some(Headroom { requests: allowance(60, 59), tokens: None })
    )]
    #[case::limit_without_remaining(&[("x-ratelimit-limit-requests", "60")], None)]
    #[case::unlimited(&[("x-ratelimit-limit-requests", "0"), ("x-ratelimit-remaining-requests", "0")], None)]
    #[case::not_a_count(&[("x-ratelimit-limit-tokens", "many"), ("x-ratelimit-remaining-tokens", "1")], None)]
    #[case::absent(&[], None)]
    fn reads_only_complete_quota_pairs(
        #[case] headers: &[(&str, &str)],
        #[case] expected: Option<Headroom>,
    ) {
        let found = Headroom::advertised(|name| {
            headers
                .iter()
                .find(|(header, _)| *header == name)
                .map(|(_, value)| *value)
        });
        assert_eq!(found, expected);
    }
}
